import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { test } from "node:test"
import type { AgentActor, AgentCommand, AgentEvent, AgentMethod, AgentReceipt, AgentSessionRecord, AgentSnapshot } from "@deskfleet/protocol/agent"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { BackendAgent } from "../../../../scripts/fixtures/backend-agent.ts"
import { AgentChannel } from "../agent/channel.ts"
import { AgentSessions } from "../agent/sessions.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { AgentProviders } from "../providers/providers.ts"
import { TestAgentQuotas } from "../fixtures/agent-quotas.ts"
import {
  formatEvidenceHandoffSummary,
  HANDOFF_EVIDENCE_MAX_ITEM_CHARS,
  HANDOFF_EVIDENCE_MAX_TOTAL_CHARS,
  READ_ONLY_INVESTIGATION_BOUNDARY,
  selectReadOnlyMode,
  type SuperEvidenceEntry,
} from "./evidence-handoff.ts"
import { superDecisionInstructions, superDecisionSchema } from "./model.ts"
import { routeSuperMessage, type SuperRouteContext, type SuperRouteResult } from "./router.ts"
import { SuperAgentService } from "./service.ts"
import { emptyState, type SuperStateStore, type SuperUserState } from "./state.ts"
import { LocalSuperStore } from "./store.ts"
import type { SuperWorkers } from "./worker.ts"
import { superWorkspaces } from "./workspaces.ts"

const actor: AgentActor = { kind: "user", userId: "alice", deviceId: "mac-1" }
const workspaceId = "ws-A"
const time = () => new Date().toISOString()

function baseContext(text: string): SuperRouteContext {
  return {
    workspaceId,
    text,
    focusTicketId: "T17",
    recentTicketIds: ["T17", "T23"],
    recent: [
      { role: "user", text: "之前网络排查结论是什么？", ticketId: "T17" },
      { role: "assistant", text: "已记录历史排查结论。", ticketId: "T17" },
    ],
    workspaces: [
      { id: "ws-A", name: "DeskFleet" },
      { id: "ws-B", name: "DeskFleet", folderHint: "work/deskfleet-b" },
    ],
    providers: [{ id: "codex", name: "Codex" }],
    tickets: [
      { id: "T17", title: "登录超时排查", scope: "只读排查登录超时根因", readOnly: true, summary: "已排除网络原因：内网 RTT < 2ms，超时发生在本地锁竞争。", sessionId: "sess-17" },
      { id: "T23", title: "归档状态排查", scope: "只读排查归档后转圈问题", readOnly: true, status: "working", summary: "正在检查状态同步链路", sessionId: "sess-23" },
    ],
    history: [{ id: "sess-17", title: "历史登录超时排查" }],
  }
}

class MemoryState implements SuperStateStore {
  data = new Map<string, SuperUserState>()
  get(uid: string) { return structuredClone(this.data.get(uid)) }
  users() { return [...this.data.keys()] }
  async update<T>(uid: string, init: () => SuperUserState, edit: (state: SuperUserState) => T) {
    const next = this.get(uid) || init()
    const result = edit(next)
    this.data.set(uid, next)
    return result
  }
}

async function until(check: () => boolean | Promise<boolean>, label = "condition") {
  for (let i = 0; i < 400; i++) {
    if (await check()) return
    await delay(5)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

function unitFixture(providers: { id: string; name: string; template?: string }[] = [{ id: "codex", name: "Codex" }]) {
  const store = new MemoryState()
  const sessions = new Map<string, AgentSnapshot>()
  const receipts = new Map<string, AgentCommand>()
  const events = new Map<string, AgentEvent[]>()
  const listeners = new Set<(event: AgentEvent) => void>()
  const calls: { method: AgentMethod; args: Record<string, unknown> }[] = []
  let route: typeof routeSuperMessage = async ctx => ({
    reason: "read-only investigation",
    actions: [{ kind: "create", title: "归档转圈调查", scope: "只读调查归档后仍转圈的根因", prompt: ctx.text, readOnly: true }],
  })
  let customHandle: ((method: AgentMethod, args: Record<string, unknown>, who: AgentActor, fallback: () => Promise<unknown>) => Promise<unknown>) | undefined

  function createSession(id: string, ws: string, provider = "codex", yolo?: boolean) {
    const session: AgentSessionRecord = {
      id, title: id, workspaceId: ws, provider, providerSessionId: `prov-${id}`,
      context: "directory", lifecycle: "ready", archiveState: "active",
      ...(yolo ? { yolo: true } : {}),
      createdAt: time(), updatedAt: time(), lastEventSeq: "0",
      capabilities: { resume: true, steering: true },
    }
    const snapshot: AgentSnapshot = { session, runs: [], turns: [], inputs: [], permissions: [], elicitations: [] }
    sessions.set(id, snapshot)
    events.set(id, [])
    return snapshot
  }

  const defaultHandle = async (method: AgentMethod, args: Record<string, unknown>, who: AgentActor) => {
    const a = args as Record<string, string>
    calls.push({ method, args: structuredClone(args) })
    let sessionId = a.sessionId
    let result: AgentSnapshot | AgentReceipt
    if (method === "_deskfleet/session/create") {
      sessionId = `session-${a.operationId}`
      result = createSession(sessionId, a.workspaceId!, a.provider, Boolean(args.yolo))
    } else if (method === "_deskfleet/input/submit") {
      const inputId = `input-${a.operationId}`
      const snap = sessions.get(sessionId!)
      if (snap) {
        snap.inputs.push({
          id: inputId, sessionId: sessionId!, submissionCommandId: a.operationId!, author: who,
          content: Array.isArray(args.content) ? args.content as AgentSnapshot["inputs"][number]["content"] : [],
          acceptedSeq: "1", state: "delivered", requestedDelivery: "backlog", createdAt: time(),
        })
      }
      result = { operationId: a.operationId!, sessionId: sessionId!, commandId: a.operationId!, inputId }
    } else {
      result = { operationId: a.operationId!, sessionId: sessionId!, commandId: a.operationId!, inputId: `input-${a.operationId}` }
    }
    receipts.set(a.operationId!, {
      method, actor: who, params: structuredClone(args), id: a.operationId!, operationId: a.operationId!,
      sessionId, status: "completed", result, isCanonical: true, receivedAt: time(),
    })
    return result
  }

  const workers: SuperWorkers = {
    handle(method, args, who) {
      const params = (args ?? {}) as Record<string, unknown>
      if (customHandle) return customHandle(method, params, who, () => defaultHandle(method, params, who)) as Promise<never>
      return defaultHandle(method, params, who) as Promise<never>
    },
    onEvent(fn) { listeners.add(fn); return () => { listeners.delete(fn) } },
    journal: {
      async list() { return [...sessions.values()].map(s => structuredClone(s.session)) },
      async read(id) { const s = sessions.get(id); if (!s) throw new Error("Unknown session"); return structuredClone(s) },
      async commands(id) { return [...receipts.values()].filter(r => r.sessionId === id) },
      async command(id) { return structuredClone(receipts.get(id)) || null },
      async history(id, seq, limit = 100) {
        return structuredClone((events.get(id) || []).filter(e => BigInt(e.seq) > BigInt(seq)).slice(0, limit))
      },
    },
  }

  const service = () => new SuperAgentService({
    registration: () => ({ teamId: "team", machineId: "machine" }),
    coordinatorModel: () => async () => ({ reason: "unused", actions: [{ kind: "answer", text: "ok" }] }),
    coordinatorOptions: async () => ({ models: [{ id: "m1", name: "M1", reasoningEfforts: ["low"] }], defaultModel: "m1", defaultReasoningEfforts: ["low"] }),
    agents: workers,
    store,
    authorize: async who => who,
    ensureDefaultWorkspace: async () => "default-ws",
    workspaces: async (_uid, includePrivate) => [
      ...(includePrivate ? [{ id: "default-ws", name: "default-ws", roots: [] }] : []),
      { id: workspaceId, name: "DeskFleet", roots: [] },
    ],
    providers: () => providers,
    route: (ctx, opts) => route(ctx, opts),
  })

  const send = (s: SuperAgentService, messageId: string, text: string, extra: Record<string, unknown> = {}) =>
    s.handle("_deskfleet/super-agent/send", { workspaceId, messageId, text, ...extra }, actor)
  const snap = (s: SuperAgentService) => s.handle("_deskfleet/super-agent/snapshot", { workspaceId }, actor)

  return {
    store, sessions, receipts, calls, workers, service, send, snap,
    setRoute: (fn: typeof route) => { route = fn },
    setHandle: (fn: typeof customHandle) => { customHandle = fn },
  }
}

test("decision schema and instructions encode read-only authority, foreground/worker division, and 5-round/12-item budget", () => {
  assert.match(JSON.stringify(superDecisionSchema), /"readOnly"/u)
  assert.match(superDecisionInstructions, /readOnly=true/u)
  assert.match(superDecisionInstructions, /5 evidence rounds/iu)
  assert.match(superDecisionInstructions, /12 cumulative evidence items/iu)
  assert.match(superDecisionInstructions, /never dispatch a worker merely to gather facts/iu)
  assert.match(superDecisionInstructions, /FIRST decision/u)
  assert.match(superDecisionInstructions, /never by conversation turn count or number of lightweight reads/iu)
  assert.match(superDecisionInstructions, /capability boundaries/iu)
  assert.match(superDecisionInstructions, /continue a single active non-stopped readOnly ticket/iu)
  assert.match(superDecisionInstructions, /never route a read-only check into a write-authorized ticket/iu)
  assert.match(superDecisionInstructions, /without requiring a preliminary read round/iu)
  assert.match(superDecisionInstructions, /create a NEW write ticket/u)
})

test("division of labor: historical conclusion answers directly; unknown root cause dispatches read-only investigation on first pass; continuity & stopped-ticket boundaries hold", async () => {
  // 1. Historical conclusion: "上次为什么排除了网络原因？" -> foreground checks history/ticket and answers directly.
  let historyCalls = 0
  const historicalAnswer = await routeSuperMessage(baseContext("上次为什么排除了网络原因？"), {
    evidence: async req => {
      if (req.kind === "ticket") return JSON.stringify({ title: "登录超时排查", summary: "RTT < 2ms，排除网络原因，根因是本地锁竞争。", sessionId: "sess-17" })
      return JSON.stringify({ messages: [{ role: "assistant", text: "实测 RTT < 2ms，排除网络波动。" }] })
    },
    model: async packet => {
      historyCalls++
      const dir = packet.directory as Array<{ id: string; readOnly?: boolean }>
      assert.equal(dir.find(t => t.id === "T17")?.readOnly, true)
      if (historyCalls === 1) return { reason: "check prior ticket conclusion", actions: [{ kind: "evidence", request: { kind: "ticket", ticketId: "T17" } }] }
      assert.match(JSON.stringify(packet.evidence), /RTT < 2ms/u)
      return { reason: "answered from historical ticket", actions: [{ kind: "answer", ticketId: "T17", text: "上次排查确认内网 RTT < 2ms，排除了网络原因，实际原因是本地锁竞争。" }] }
    },
  })
  assert.equal(historyCalls, 2)
  assert.equal(historicalAnswer.actions[0]?.kind, "answer")

  // 2. Unknown root cause: "这个任务明明已经归档，为什么还在转圈？帮我查清原因" -> first decision creates read-only investigation.
  let rootCauseCalls = 0
  const investigation = await routeSuperMessage(baseContext("这个任务明明已经归档，为什么还在转圈？帮我查清原因"), {
    model: async () => {
      rootCauseCalls++
      return {
        reason: "unknown root cause requires read-only investigation",
        actions: [{
          kind: "create",
          title: "排查归档后仍转圈",
          scope: "只读调查归档后状态仍转圈的根因，不修改代码",
          prompt: "调查任务归档后界面仍在转圈的原因，只查原因不改文件。",
          readOnly: true,
        }],
      }
    },
  })
  assert.equal(rootCauseCalls, 1)
  assert.equal(investigation.actions[0]?.kind, "create")
  assert.equal(investigation.actions[0]?.kind === "create" && investigation.actions[0].readOnly, true)

  // 3. Explicit continuation of the same non-stopped read-only investigation reuses the ticket.
  const continued = await routeSuperMessage({
    ...baseContext("顺便查一下前端快照轮询是不是没清理，先别改代码"),
    quote: { text: "正在检查状态同步链路", ticketId: "T23" },
  }, {
    model: async packet => {
      const cards = packet.cards as Array<{ id: string; readOnly?: boolean }>
      assert.equal(cards.find(c => c.id === "T23")?.readOnly, true)
      return { reason: "same active read-only investigation", actions: [{ kind: "continue", ticketId: "T23", prompt: "顺便检查前端快照轮询是否遗漏清理状态，只读排查" }] }
    },
  })
  assert.equal(continued.actions[0]?.kind, "continue")
  assert.equal(continued.actions[0]?.kind === "continue" && continued.actions[0].ticketId, "T23")

  // 4. Referencing a stopped ticket without explicit resume creates a new read-only investigation and leaves the old ticket stopped.
  const stoppedCtx: SuperRouteContext = {
    ...baseContext("基于刚才那个排查线索，帮我查一下归档后为什么还在转圈"),
    quote: { text: "已停止", ticketId: "T23" },
    tickets: [
      baseContext("").tickets[0]!,
      { ...baseContext("").tickets[1]!, status: "stopped" },
    ],
  }
  let stoppedCalls = 0
  const newFromStopped = await routeSuperMessage(stoppedCtx, {
    model: async packet => {
      stoppedCalls++
      if (stoppedCalls === 1) {
        // Attempting to implicitly continue the stopped ticket MUST be rejected in code.
        return { reason: "try continue stopped", actions: [{ kind: "continue", ticketId: "T23", prompt: "继续查" }] }
      }
      assert.match(String(packet.validationError), /stopped ticket/iu)
      return {
        reason: "open new read-only investigation referencing stopped ticket",
        actions: [{ kind: "create", title: "归档转圈新调查", scope: "只读调查归档转圈根因", prompt: "参考 T23 线索新开只读调查", ticketId: "T23", readOnly: true }],
      }
    },
  })
  assert.equal(stoppedCalls, 2)
  assert.equal(newFromStopped.actions[0]?.kind, "create")
  assert.equal(newFromStopped.actions[0]?.kind === "create" && newFromStopped.actions[0].readOnly, true)
  assert.equal(newFromStopped.actions[0]?.kind === "create" && newFromStopped.actions[0].ticketId, "T23")

  // 5. Explicit resume of the stopped ticket succeeds with resumeStopped: true.
  const resumed = await routeSuperMessage({ ...stoppedCtx, text: "恢复刚才停掉的归档状态排查" }, {
    model: async () => ({
      reason: "user explicitly asked to resume stopped investigation",
      actions: [{ kind: "continue", ticketId: "T23", prompt: "恢复归档状态排查", resumeStopped: true }],
    }),
  })
  assert.equal(resumed.actions[0]?.kind, "continue")
  assert.equal(resumed.actions[0]?.kind === "continue" && resumed.actions[0].resumeStopped, true)

  // 6. Multiple plausible projects or tickets -> clarify.
  const ambiguous = await routeSuperMessage(baseContext("帮我查一下 DeskFleet 里的那个状态问题"), {
    model: async () => ({
      reason: "multiple workspaces match DeskFleet",
      actions: [{ kind: "clarify", text: "有两个同名项目 DeskFleet（ws-A 与 ws-B work/deskfleet-b），请问查哪一个？" }],
    }),
  })
  assert.equal(ambiguous.actions[0]?.kind, "clarify")
})

test("dual evidence budget: 5 rounds x 1 item = 5 delivers last batch for final judgment (answer, read-only handoff, or clarify)", async () => {
  for (const finalKind of ["answer", "create", "clarify"] as const) {
    const readPaths: string[] = []
    const observedBudgets: Array<{ roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean; remainingReads: number }> = []
    let calls = 0
    const result = await routeSuperMessage(baseContext("排查归档后转圈原因"), {
      evidence: async req => {
        assert.equal(req.kind, "read")
        readPaths.push(req.path!)
        return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `CLUE_${req.path}: archiveState not cleared in ${req.path}`, truncated: false })
      },
      model: async packet => {
        calls++
        const b = packet.evidenceBudget as typeof observedBudgets[number]
        observedBudgets.push({ ...b, remainingReads: packet.remainingReads as number })
        if (calls <= 5) {
          return {
            reason: `round ${calls}`,
            actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `src/file-${calls}.ts` } }],
          }
        }
        // Final judgment pass after round 5 MUST see the 5th batch AND exhausted budget!
        assert.equal((packet.evidence as unknown[]).length, 5)
        assert.match(JSON.stringify(packet.evidence), /CLUE_src\/file-5\.ts/u)
        assert.equal(b.roundsUsed, 5)
        assert.equal(b.remainingRounds, 0)
        assert.equal(b.itemsUsed, 5)
        assert.equal(b.remainingItems, 0)
        assert.equal(b.exhausted, true)
        assert.equal(packet.remainingReads, 0)
        if (finalKind === "answer") return { reason: "enough evidence after 5 rounds", actions: [{ kind: "answer", text: "根据 file-5.ts 已查清原因。" }] }
        if (finalKind === "clarify") return { reason: "missing user-only choice", actions: [{ kind: "clarify", text: "请问要排查桌面端还是 Web 端？" }] }
        return {
          reason: "need deeper worker investigation",
          actions: [{
            kind: "create",
            title: "深入排查归档转圈",
            scope: "只读排查归档后仍转圈根因",
            prompt: "已有 file-1..5 线索，待查线索：核对 snapshot replay 是否漏清 status。",
            readOnly: true,
          }],
        }
      },
    })
    assert.equal(readPaths.length, 5)
    assert.equal(calls, 6)
    assert.equal(result.actions[0]?.kind, finalKind)
    assert.ok(result.evidenceSummary?.includes("CLUE_src/file-5.ts"))
    assert.deepEqual(observedBudgets.map(b => [b.roundsUsed, b.remainingRounds, b.itemsUsed, b.remainingItems, b.exhausted, b.remainingReads]), [
      [0, 5, 0, 12, false, 12],
      [1, 4, 1, 11, false, 11],
      [2, 3, 2, 10, false, 10],
      [3, 2, 3, 9, false, 9],
      [4, 1, 4, 8, false, 8],
      [5, 0, 5, 0, true, 0],
    ])
  }
})

test("dual evidence budget: 2 rounds x 6 items = 12 delivers last batch for final judgment and reports 0 remaining reads", async () => {
  const readPaths: string[] = []
  let calls = 0
  const result = await routeSuperMessage(baseContext("排查归档后转圈原因"), {
    evidence: async req => {
      assert.equal(req.kind, "read")
      readPaths.push(req.path!)
      return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `EVIDENCE_${req.path}`, truncated: false })
    },
    model: async packet => {
      calls++
      const b = packet.evidenceBudget as { roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean }
      if (calls === 1) {
        assert.deepEqual(b, { roundsUsed: 0, maxRounds: 5, remainingRounds: 5, itemsUsed: 0, maxItems: 12, remainingItems: 12, exhausted: false })
        return {
          reason: "batch 1 of 6",
          actions: Array.from({ length: 6 }, (_, i) => ({
            kind: "evidence",
            request: { kind: "read", workspaceId, rootIndex: 0, path: `src/a${i + 1}.ts` },
          })),
        }
      }
      if (calls === 2) {
        assert.deepEqual(b, { roundsUsed: 1, maxRounds: 5, remainingRounds: 4, itemsUsed: 6, maxItems: 12, remainingItems: 6, exhausted: false })
        return {
          reason: "batch 2 of 6",
          actions: Array.from({ length: 6 }, (_, i) => ({
            kind: "evidence",
            request: { kind: "read", workspaceId, rootIndex: 0, path: `src/b${i + 1}.ts` },
          })),
        }
      }
      // After 2 rounds reading 12 items, budget MUST be exhausted with remainingRounds=0, remainingItems=0, remainingReads=0!
      assert.deepEqual(b, { roundsUsed: 2, maxRounds: 5, remainingRounds: 0, itemsUsed: 12, maxItems: 12, remainingItems: 0, exhausted: true })
      assert.equal(packet.remainingReads, 0)
      assert.equal((packet.evidence as unknown[]).length, 12)
      assert.match(JSON.stringify(packet.evidence), /EVIDENCE_src\/b6\.ts/u)
      return {
        reason: "handoff with all 12 items",
        actions: [{
          kind: "create",
          title: "归档转圈深度调查",
          scope: "只读调查归档后转圈问题",
          prompt: "待查线索：核对 b6.ts 中的 replay 状态回写逻辑。",
          readOnly: true,
        }],
      }
    },
  })
  assert.equal(calls, 3)
  assert.equal(readPaths.length, 12)
  assert.equal(result.actions[0]?.kind, "create")
  assert.ok(result.evidenceSummary)
  assert.ok(result.evidenceSummary.length <= HANDOFF_EVIDENCE_MAX_TOTAL_CHARS)
  assert.match(result.evidenceSummary, /EVIDENCE_src\/b6\.ts/u)
})

test("partial remaining quota: at 10/12 read, requesting 3 reads rejects the entire batch without deducting quota and reports exactly 2 remaining", async () => {
  for (const recoveryMode of ["shrink_to_2", "answer_directly"] as const) {
    const readPaths: string[] = []
    let calls = 0
    const result = await routeSuperMessage(baseContext("查一下 12 条边界"), {
      evidence: async req => {
        assert.equal(req.kind, "read")
        readPaths.push(req.path!)
        return JSON.stringify({ workspaceId, rootIndex: 0, path: req.path, firstLine: 1, text: `DATA_${req.path}`, truncated: false })
      },
      model: async packet => {
        calls++
        const b = packet.evidenceBudget as { roundsUsed: number; remainingRounds: number; itemsUsed: number; remainingItems: number; exhausted: boolean }
        if (calls === 1) {
          return {
            reason: "read 6",
            actions: Array.from({ length: 6 }, (_, i) => ({ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `r1-${i}.ts` } })),
          }
        }
        if (calls === 2) {
          return {
            reason: "read 4 (total 10)",
            actions: Array.from({ length: 4 }, (_, i) => ({ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `r2-${i}.ts` } })),
          }
        }
        if (calls === 3) {
          assert.equal(b.itemsUsed, 10)
          assert.equal(b.remainingItems, 2)
          assert.equal(b.roundsUsed, 2)
          assert.equal(b.remainingRounds, 3)
          // Request 3 when only 2 remain -> entire batch must be rejected without reading any!
          return {
            reason: "over-budget batch of 3",
            actions: [
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-1.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-2.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "over-3.ts" } },
            ],
          }
        }
        if (calls === 4) {
          // Verify ZERO items from the rejected batch were read and NO quota was deducted!
          assert.equal(readPaths.length, 10)
          assert.ok(!readPaths.some(p => p.startsWith("over-")))
          assert.equal(b.itemsUsed, 10)
          assert.equal(b.remainingItems, 2)
          assert.equal(b.roundsUsed, 2)
          assert.equal(b.remainingRounds, 3)
          assert.equal(packet.remainingReads, 2)
          assert.match(String(packet.validationError), /only 2 reads remain/iu)
          assert.match(String(packet.validationError), /0 items were read/iu)
          if (recoveryMode === "answer_directly") {
            return { reason: "enough evidence without reading more", actions: [{ kind: "answer", text: "已有 10 条证据足够直接回答。" }] }
          }
          return {
            reason: "shrink batch to 2",
            actions: [
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "final-1.ts" } },
              { kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: "final-2.ts" } },
            ],
          }
        }
        // Pass 5 after shrinking to 2: all 12 items now available, exhausted=true!
        assert.equal(readPaths.length, 12)
        assert.equal(b.itemsUsed, 12)
        assert.equal(b.remainingItems, 0)
        assert.equal(b.exhausted, true)
        assert.match(JSON.stringify(packet.evidence), /DATA_final-2\.ts/u)
        return { reason: "answered after shrinking to 2", actions: [{ kind: "answer", text: "缩减到 2 条后拿到 final-2.ts，已确认原因。" }] }
      },
    })
    assert.equal(result.actions[0]?.kind, "answer")
    assert.equal(readPaths.length, recoveryMode === "shrink_to_2" ? 12 : 10)
  }
})

test("formatEvidenceHandoffSummary compresses 12 verbose items to <= 6,000 total chars and ~400 chars per item while preserving key clues", () => {
  const entries: SuperEvidenceEntry[] = Array.from({ length: 12 }, (_, i) => ({
    request: { kind: "read", workspaceId, rootIndex: 0, path: `apps/daemon/src/super-agent/module-${i + 1}.ts`, line: (i + 1) * 10 },
    result: JSON.stringify({
      workspaceId,
      rootIndex: 0,
      path: `apps/daemon/src/super-agent/module-${i + 1}.ts`,
      firstLine: (i + 1) * 10,
      text: `HEAD_CLUE_${i + 1}: archiveState check in module-${i + 1}.ts\n` + "padding ".repeat(220) + `\nTAIL_CLUE_${i + 1}: status='working' not cleared on archive`,
      truncated: false,
    }),
  }))
  const summary = formatEvidenceHandoffSummary(entries)
  assert.ok(summary.length <= HANDOFF_EVIDENCE_MAX_TOTAL_CHARS, `expected <= ${HANDOFF_EVIDENCE_MAX_TOTAL_CHARS}, got ${summary.length}`)
  const blocks = summary.split("\n\n")
  assert.equal(blocks.length, 12)
  for (let i = 0; i < 12; i++) {
    const [header, ...bodyLines] = blocks[i]!.split("\n")
    const body = bodyLines.join("\n")
    assert.match(header!, new RegExp(`module-${i + 1}\\.ts:${(i + 1) * 10}`, "u"))
    assert.ok(body.length <= HANDOFF_EVIDENCE_MAX_ITEM_CHARS, `item ${i + 1} body length ${body.length} > ${HANDOFF_EVIDENCE_MAX_ITEM_CHARS}`)
    assert.ok(body.includes(`HEAD_CLUE_${i + 1}`), `item ${i + 1} missing head clue`)
    assert.ok(body.includes(`TAIL_CLUE_${i + 1}`), `item ${i + 1} missing tail clue`)
  }
})

test("selectReadOnlyMode picks advertised read-only or manual approval mode without inferring from provider name", () => {
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "agent",
    options: [
      { id: "read-only", name: "Read-only" },
      { id: "workspace-write", name: "Workspace access" },
      { id: "agent", name: "Auto review" },
      { id: "agent-full-access", name: "Full access" },
    ],
  }), "read-only")
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "acceptEdits",
    options: [
      { id: "default", name: "Manual" },
      { id: "acceptEdits", name: "Accept edits" },
      { id: "bypassPermissions", name: "Bypass" },
    ],
  }), "default")
  assert.equal(selectReadOnlyMode({
    id: "mode",
    currentValue: "default",
    options: [{ id: "default", name: "Manual" }, { id: "plan", name: "Plan" }],
  }), undefined)
})

test("read-only investigation inherits room auto-approve, strips inherited write mode, preserves readOnly and evidence leads on retry, and reconciles uncertain receipts", async t => {
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())

  // Project normally allows auto-approve and workspace-write mode.
  f.setHandle(async (method, args, _who, fallback) => {
    if (method === "_deskfleet/agent/configuration") {
      return {
        provider: { id: "codex", name: "Codex" },
        models: null,
        reasoningEfforts: null,
        modes: { id: "mode", currentValue: "agent", options: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace access" }] },
      }
    }
    return fallback()
  })
  await service.handle("_deskfleet/super-agent/settings", {
    workspaceId,
    workerSelection: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
    workerMode: { provider: "codex", mode: "workspace-write" },
    workerAutoApprove: true,
  }, actor)

  // 1. Confirmed non-delivery failure on a read-only investigation with foreground evidence -> retry preserves original ticket, readOnly, inherited yolo, stripped mode, and evidence leads!
  let failCreate = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/session/create" && failCreate) {
      failCreate = false
      f.receipts.set(String(args.operationId), {
        method, actor: who, params: structuredClone(args), id: String(args.operationId), operationId: String(args.operationId),
        status: "rejected", error: "Temporary worker slot refusal", isCanonical: true, receivedAt: time(),
      })
      throw new Error("Temporary worker slot refusal")
    }
    return fallback()
  })
  const evidenceSummary = "1. [read src/archive.ts:42]\nL42: archiveState leaves status='working' intact"
  f.setRoute(async (): Promise<SuperRouteResult> => ({
    reason: "handoff after evidence",
    evidenceSummary,
    actions: [{
      kind: "create",
      title: "排查归档后转圈",
      scope: "只读排查归档后仍转圈原因",
      prompt: "待查线索：核对 archive 事件和 replay 顺序。",
      readOnly: true,
    }],
  }))

  await f.send(service, "inv-1", "这个任务明明已经归档，为什么还在转圈？帮我查清原因")
  await until(() => f.store.get("alice")?.intents[0]?.phase === "failed", "initial create failure")

  const failedSnap = await f.snap(service)
  assert.equal(failedSnap.tickets.length, 1)
  assert.equal(failedSnap.tickets[0]!.readOnly, true)
  const failedMsg = failedSnap.messages.find(m => m.id === "inv-1")!
  assert.equal(failedMsg.state, "failed")
  assert.equal(failedMsg.retryable, true)
  const failedIntent = f.store.get("alice")!.intents[0]!
  assert.equal(failedIntent.readOnly, true)
  assert.deepEqual(failedIntent.workerSelection, { model: "gpt-6.2-sol", reasoningEffort: "high" })
  assert.ok(failedIntent.prompt.includes("这个任务明明已经归档，为什么还在转圈？帮我查清原因"))
  assert.ok(failedIntent.prompt.includes(evidenceSummary))
  assert.ok(failedIntent.prompt.includes("待查线索：核对 archive 事件和 replay 顺序。"))
  assert.ok(failedIntent.prompt.includes(READ_ONLY_INVESTIGATION_BOUNDARY))

  // Concurrent retry attempts -> only ONE wins, reuses SAME ticket, inherits room yolo=true, strips mode, preserves readOnly & leads, 1 ack & 1 dispatch marker!
  const retryReq = { workspaceId, messageId: "inv-1", text: "这个任务明明已经归档，为什么还在转圈？帮我查清原因", retry: true }
  await Promise.allSettled([
    service.handle("_deskfleet/super-agent/send", retryReq, actor),
    service.handle("_deskfleet/super-agent/send", retryReq, actor),
  ])
  await until(() => f.store.get("alice")?.intents[0]?.phase === "sent", "retried dispatch sent")

  const retriedSnap = await f.snap(service)
  assert.equal(retriedSnap.tickets.length, 1)
  assert.equal(retriedSnap.tickets[0]!.id, failedSnap.tickets[0]!.id)
  assert.equal(retriedSnap.tickets[0]!.readOnly, true)
  assert.equal(retriedSnap.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "inv-1").length, 1)
  assert.equal(retriedSnap.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "inv-1").length, 1)

  const createCalls = f.calls.filter(c => c.method === "_deskfleet/session/create")
  assert.equal(createCalls.length, 1)
  assert.equal(createCalls[0]!.args.readOnly, true)
  assert.equal(createCalls[0]!.args.yolo, true)
  assert.equal(createCalls[0]!.args.mode, undefined)
  assert.equal(createCalls[0]!.args.model, "gpt-6.2-sol")
  assert.equal(createCalls[0]!.args.reasoningEffort, "high")

  // 2. Normal (non-readOnly) task in the SAME project still inherits workerAutoApprove=true and mode="workspace-write"!
  f.setRoute(async ctx => ({
    reason: "authorized edit",
    actions: [{ kind: "create", title: "修复归档转圈", scope: "修改代码修复归档转圈", prompt: ctx.text }],
  }))
  await f.send(service, "write-1", "原因清楚了，现在改代码修掉")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "write-1")?.phase === "sent", "normal write sent")
  const writeCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
  assert.equal(writeCreate.args.yolo, true)
  assert.equal(writeCreate.args.mode, "workspace-write")
  assert.equal(writeCreate.args.readOnly, undefined)

  // 3. Uncertain delivery receipt: retry MUST verify journal delivery status first instead of creating a duplicate task!
  f.setRoute(async ctx => ({
    reason: "second investigation",
    actions: [{ kind: "create", title: "排查二次转圈", scope: "只读排查", prompt: ctx.text, readOnly: true }],
  }))
  let uncertainSubmitId = ""
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit") {
      uncertainSubmitId = String(args.operationId)
      f.receipts.set(uncertainSubmitId, {
        method, actor: who, params: structuredClone(args), id: uncertainSubmitId, operationId: uncertainSubmitId,
        sessionId: String(args.sessionId), status: "uncertain",
        result: { operationId: uncertainSubmitId, sessionId: String(args.sessionId), commandId: uncertainSubmitId, inputId: `input-${uncertainSubmitId}` },
        isCanonical: true, receivedAt: time(),
      })
      throw new Error("Transport dropped before ack")
    }
    return fallback()
  })

  await f.send(service, "unc-1", "再查一下重启后的状态同步")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-1")?.phase === "uncertain", "uncertain intent")
  const ticketsBeforeUncertainRetry = (await f.snap(service)).tickets.length

  // While still uncertain in journal -> retry refuses and creates ZERO duplicate tasks!
  await assert.rejects(
    service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-1", text: "再查一下重启后的状态同步", retry: true }, actor),
    /unconfirmed/iu,
  )
  assert.equal((await f.snap(service)).tickets.length, ticketsBeforeUncertainRetry)

  // Once journal confirms completed delivery -> retry reconciles to sent with ZERO extra submit calls!
  f.receipts.get(uncertainSubmitId)!.status = "completed"
  const submitsBeforeReconcile = f.calls.filter(c => c.method === "_deskfleet/input/submit").length
  const reconciled = await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-1", text: "再查一下重启后的状态同步", retry: true }, actor)
  assert.equal(reconciled.messages.find(m => m.id === "unc-1")?.state, "assigned")
  assert.equal(reconciled.tickets.length, ticketsBeforeUncertainRetry)
  assert.equal(f.calls.filter(c => c.method === "_deskfleet/input/submit").length, submitsBeforeReconcile)

  // 4. Uncertain receipt where journal later confirms REJECTED -> retry reconciles to failed and retries on original ticket, original read-only permissions, and original session!
  f.setRoute(async ctx => ({
    reason: "third investigation",
    evidenceSummary: "1. [read src/sync.ts:10]\nL10: pending flag stays true",
    actions: [{ kind: "create", title: "排查同步卡死", scope: "只读排查同步卡死", prompt: "待查线索：检查 sync.ts 退出分支。", readOnly: true }],
  }))
  let rejectedSubmitId = ""
  let failOnceSubmit = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit" && failOnceSubmit) {
      failOnceSubmit = false
      rejectedSubmitId = String(args.operationId)
      f.receipts.set(rejectedSubmitId, {
        method, actor: who, params: structuredClone(args), id: rejectedSubmitId, operationId: rejectedSubmitId,
        sessionId: String(args.sessionId), status: "uncertain",
        result: { operationId: rejectedSubmitId, sessionId: String(args.sessionId), commandId: rejectedSubmitId, inputId: `input-${rejectedSubmitId}` },
        isCanonical: true, receivedAt: time(),
      })
      throw new Error("RPC timeout before journal settled")
    }
    return fallback()
  })
  await f.send(service, "unc-rej", "为什么同步一直卡着？帮我查清原因")
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-rej")?.phase === "uncertain", "unc-rej uncertain")
  const uncRejTicket = (await f.snap(service)).tickets.find(tk => tk.title === "排查同步卡死")!
  const uncRejSessionId = uncRejTicket.sessionId!
  const createCountBeforeUncRejRetry = f.calls.filter(c => c.method === "_deskfleet/session/create").length
  f.receipts.get(rejectedSubmitId)!.status = "rejected"
  f.receipts.get(rejectedSubmitId)!.error = "Session busy during handoff"
  await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: "unc-rej", text: "为什么同步一直卡着？帮我查清原因", retry: true }, actor)
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "unc-rej")?.phase === "sent", "unc-rej retried and sent")
  const afterUncRej = await f.snap(service)
  assert.equal(afterUncRej.tickets.filter(tk => tk.title === "排查同步卡死").length, 1)
  assert.equal(afterUncRej.tickets.find(tk => tk.id === uncRejTicket.id)?.sessionId, uncRejSessionId)
  assert.equal(afterUncRej.tickets.find(tk => tk.id === uncRejTicket.id)?.readOnly, true)
  assert.equal(f.calls.filter(c => c.method === "_deskfleet/session/create").length, createCountBeforeUncRejRetry, "must reuse existing session instead of creating a second one")
  const retriedSubmit = f.calls.filter(c => c.method === "_deskfleet/input/submit").at(-1)!
  assert.equal(retriedSubmit.args.sessionId, uncRejSessionId)
  assert.match(JSON.stringify(retriedSubmit.args.content), /pending flag stays true/u)
  assert.match(JSON.stringify(retriedSubmit.args.content), /待查线索：检查 sync\.ts 退出分支/u)
})

test("duplicate send, retry, and stop concurrency create at most one ticket with one ack/handoff and distinguish dispatching vs delivered states", async t => {
  const f = unitFixture()
  const service = f.service()
  let releaseSubmit!: () => void
  let holdSubmit = true
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit" && holdSubmit) {
      holdSubmit = false
      await new Promise<void>(resolve => { releaseSubmit = resolve })
    }
    return fallback()
  })
  await service.init()
  t.after(() => { releaseSubmit?.(); return service.close() })

  // Duplicate concurrent send with identical messageId
  await Promise.all([
    f.send(service, "dup-1", "归档后为什么还在转圈？帮我查清原因"),
    f.send(service, "dup-1", "归档后为什么还在转圈？帮我查清原因"),
  ])
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "dup-1")?.phase === "working", "working dispatch")

  // Before delivery confirmation: dispatching=true, no inputId yet, single ack & single dispatch marker.
  const inFlight = await f.snap(service)
  assert.equal(inFlight.tickets.length, 1)
  const inFlightMarkers = inFlight.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1")
  assert.equal(inFlightMarkers.length, 1)
  assert.equal(inFlightMarkers[0]!.dispatching, true)
  assert.equal(inFlightMarkers[0]!.inputId, undefined)
  assert.equal(inFlight.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "dup-1").length, 1)

  // Release submit -> delivery confirmed: dispatching cleared, inputId present.
  releaseSubmit()
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "dup-1")?.phase === "sent", "sent dispatch")
  const delivered = await f.snap(service)
  const confirmedMarker = delivered.messages.find(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1")!
  assert.equal(confirmedMarker.dispatching, undefined)
  assert.ok(confirmedMarker.inputId)
  assert.equal(delivered.messages.filter(m => m.kind === "dispatch" && m.sourceMessageId === "dup-1").length, 1)
  assert.equal(delivered.feedback?.items.filter(item => item.kind === "ack" && item.sourceMessageId === "dup-1").length, 1)

  // Stop racing with a failing submit settles cleanly to stopped (never stuck in unconfirmed) and creates at most 1 ticket.
  let releaseFail!: () => void
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/input/submit") {
      await new Promise<void>(resolve => { releaseFail = resolve })
      throw new Error("Transient submit error")
    }
    return fallback()
  })
  await f.send(service, "race-stop", "查一下另一个转圈问题")
  await until(() => !!releaseFail, "in-flight submit")
  await service.handle("_deskfleet/super-agent/stop", { workspaceId, messageId: "race-stop", revision: 0 }, actor)
  releaseFail()
  await until(() => f.store.get("alice")?.intents.find(i => i.messageId === "race-stop")?.stop?.state === "stopped", "stop settled after race")
  const afterRace = await f.snap(service)
  assert.equal(afterRace.tickets.filter(tk => tk.title === "归档转圈调查").length, 2)
  const raceMarker = afterRace.messages.find(m => m.kind === "dispatch" && m.sourceMessageId === "race-stop")!
  assert.equal(raceMarker.stopState, "stopped")
  assert.equal(raceMarker.dispatching, undefined)
})

test("read-only worker creation and retry inherit project auto-approve (on and off) while preserving readOnly and stripping write mode", async t => {
  const f = unitFixture()
  const service = f.service()
  await service.init()
  t.after(() => service.close())

  let failNextCreate = false
  f.setHandle(async (method, args, who, fallback) => {
    if (method === "_deskfleet/agent/configuration") {
      return {
        provider: { id: "codex", name: "Codex" },
        models: null,
        reasoningEfforts: null,
        modes: { id: "mode", currentValue: "agent", options: [{ id: "read-only", name: "Read-only" }, { id: "workspace-write", name: "Workspace access" }] },
      }
    }
    if (method === "_deskfleet/session/create" && failNextCreate) {
      failNextCreate = false
      f.receipts.set(String(args.operationId), {
        method, actor: who, params: structuredClone(args), id: String(args.operationId), operationId: String(args.operationId),
        status: "rejected", error: "Transient create failure", isCanonical: true, receivedAt: time(),
      })
      throw new Error("Transient create failure")
    }
    return fallback()
  })

  f.setRoute(async ctx => ({
    reason: "read-only investigation",
    actions: [{ kind: "create", title: ctx.text, scope: "只读排查原因，不修改文件", prompt: ctx.text, readOnly: true }],
  }))

  await service.handle("_deskfleet/super-agent/settings", {
    workspaceId,
    workerSelection: { provider: "codex", model: "gpt-6.2-sol", reasoningEffort: "high" },
    workerMode: { provider: "codex", mode: "workspace-write" },
  }, actor)

  for (const autoApprove of [true, false] as const) {
    await service.handle("_deskfleet/super-agent/settings", { workspaceId, workerAutoApprove: autoApprove }, actor)

    // Direct creation
    const directId = `ro-direct-${autoApprove}`
    await f.send(service, directId, `直接创建只读调查 auto=${autoApprove}`)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === directId)?.phase === "sent", directId)
    const directCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
    assert.equal(directCreate.args.readOnly, true)
    // Explicit false when auto-approve is off so session defaults cannot elevate YOLO.
    assert.equal(directCreate.args.yolo, autoApprove)
    assert.equal(directCreate.args.mode, undefined)
    assert.equal(directCreate.args.model, "gpt-6.2-sol")
    assert.equal(directCreate.args.reasoningEffort, "high")

    // Failed creation -> retry
    failNextCreate = true
    const retryId = `ro-retry-${autoApprove}`
    await f.send(service, retryId, `重试创建只读调查 auto=${autoApprove}`)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === retryId)?.phase === "failed", `${retryId} failed`)
    const failedTicketId = f.store.get("alice")!.intents.find(i => i.messageId === retryId)!.ticketId
    await service.handle("_deskfleet/super-agent/send", { workspaceId, messageId: retryId, text: `重试创建只读调查 auto=${autoApprove}`, retry: true }, actor)
    await until(() => f.store.get("alice")?.intents.find(i => i.messageId === retryId)?.phase === "sent", `${retryId} sent`)
    const retriedIntent = f.store.get("alice")!.intents.find(i => i.messageId === retryId)!
    assert.equal(retriedIntent.ticketId, failedTicketId)
    assert.equal(retriedIntent.readOnly, true)
    assert.ok(retriedIntent.prompt.includes(READ_ONLY_INVESTIGATION_BOUNDARY))
    const retryCreate = f.calls.filter(c => c.method === "_deskfleet/session/create").at(-1)!
    assert.equal(retryCreate.args.readOnly, true)
    assert.equal(retryCreate.args.yolo, autoApprove)
    assert.equal(retryCreate.args.mode, undefined)
    assert.equal(retryCreate.args.model, "gpt-6.2-sol")
    assert.equal(retryCreate.args.reasoningEffort, "high")
  }
})

test("integration: read-only investigation with real AgentSessions clamps mode to read-only and inherits project auto-approve on both creation and retry (on and off)", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-readonly-int-"))
  const root = join(directory, "project")
  await mkdir(root)
  const backend = new BackendAgent()
  const originalConnect = backend.connect.bind(backend)
  const modesAtPrompt: string[] = []
  backend.connect = async (config, client) => {
    const connection = await originalConnect(config, {
      ...client,
      ...(client.requestPermission ? {
        requestPermission: (params, signal) => client.requestPermission!({
          ...params,
          options: params.options.some(option => option.optionId === "deny")
            ? params.options
            : [...params.options, { optionId: "deny", name: "Reject", kind: "reject_once" }],
        }, signal),
      } : {}),
    })
    let mode = "agent" // Simulates Codex default Auto review (workspace-write)
    const options = () => [{
      id: "mode", name: "Mode", type: "select" as const, category: "mode", currentValue: mode,
      options: [
        { value: "read-only", name: "Read-only" },
        { value: "workspace-write", name: "Workspace access" },
        { value: "agent", name: "Auto review" },
      ],
    }]
    const create = connection.newSession.bind(connection)
    connection.newSession = async params => ({ ...await create(params), configOptions: options() })
    connection.resume = async () => ({ configOptions: options() })
    connection.setConfigOption = async params => { mode = String(params.value); return { configOptions: options() } }
    const prompt = connection.prompt.bind(connection)
    connection.prompt = params => { modesAtPrompt.push(mode); return prompt(params) }
    return connection
  }

  const catalog = new DaemonCatalog(directory)
  await catalog.init()
  const store = new LocalSuperStore<SuperUserState>(catalog.native)
  await store.init()
  const providers = new AgentProviders(directory, backend)
  await providers.init()
  const workers = new AgentSessions(catalog, catalog.native, backend, providers, undefined, undefined, new TestAgentQuotas())
  await workers.init()
  let failNextWorkerCreate = false
  const workerFacade: SuperWorkers = {
    journal: workers.journal,
    onEvent: fn => workers.onEvent(fn),
    handle(method, params, who) {
      if (method === "_deskfleet/session/create" && failNextWorkerCreate) {
        failNextWorkerCreate = false
        return Promise.reject(new Error("Simulated transient create error")) as Promise<never>
      }
      return workers.handle(method, params, who)
    },
  }
  const service = new SuperAgentService({
    registration: () => ({ teamId: "team", machineId: "machine" }),
    coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
    coordinatorModel: () => async () => { throw new Error("unused") },
    agents: workerFacade,
    store,
    providers: () => providers.metadata().providers,
    ...superWorkspaces(catalog, directory),
    authorize: async who => who,
    route: async ctx => ({
      reason: ctx.text.includes("修复") ? "write fix" : "read-only investigation",
      actions: [{
        kind: "create",
        title: ctx.text.slice(0, 30),
        scope: ctx.text.includes("修复") ? "修改代码修复问题" : "只读排查归档后转圈原因",
        prompt: ctx.text,
        context: "directory",
        ...(ctx.text.includes("修复") ? {} : { readOnly: true }),
      }],
    }),
  })
  await service.init()
  const replies = new Map<number, { result?: unknown; error?: { message: string } }>()
  let buffer = "", seq = 0
  const channel = new AgentChannel({
    journal: workers.journal,
    onEvent: fn => workers.onEvent(fn),
    handle: (method, params, who) => workers.handle(method, params, who),
    superAgent: (method, params, who) => service.handle(method, params, who),
  }, actor, async bytes => {
    buffer += Buffer.from(bytes).toString()
    let idx: number
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const reply = JSON.parse(buffer.slice(0, idx))
      buffer = buffer.slice(idx + 1)
      if (typeof reply.id === "number") replies.set(reply.id, reply)
    }
  }, err => { throw err })
  async function call<T>(method: string, params: object): Promise<T> {
    const id = ++seq
    channel.receive(Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"))
    await until(() => replies.has(id), `rpc ${method}`)
    const response = replies.get(id)!
    replies.delete(id)
    if (response.error) throw new Error(response.error.message)
    return response.result as T
  }
  t.after(async () => {
    channel.close()
    try { await Promise.all([service.close(), workers.close()]); await store.close() } finally { await catalog.close(); await rm(directory, { recursive: true, force: true }) }
  })

  await call("initialize", { protocolVersion: 1 })
  const wsId = (await catalog.native.createWorkspace("Project", [{ path: root }])).id
  const { id: provider } = await providers.create({ template: "codex", name: "Fixture Codex", env: {}, inheritShellEnvironment: false })

  // Enable project-level auto-approve and workspace-write default mode.
  await call("_deskfleet/super-agent/settings", {
    workspaceId: wsId,
    workerMode: { provider, mode: "workspace-write" },
    workerAutoApprove: true,
  })

  // 1a. Auto-approve ON, direct creation: inherits yolo=true while clamping mode to read-only!
  const roOnText = "归档后为什么还在转圈？帮我查清原因"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: roOnText })
  let roOnTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.title === roOnText.slice(0, 30))
    if (found?.sessionId && !found.status) { roOnTicket = found; return true }
    return false
  }, "read-only worker with auto-approve ON completed")
  assert.equal(roOnTicket.readOnly, true)
  const roOnSession = await workers.journal.read(roOnTicket.sessionId!)
  assert.equal(roOnSession.session.yolo, true)
  assert.equal(modesAtPrompt[0], "read-only")

  // 1b. Auto-approve ON, failed creation -> retry: reuses same ticket, inherits yolo=true, clamps mode to read-only!
  failNextWorkerCreate = true
  const roOnRetryMsgId = randomUUID()
  const roOnRetryText = "重试排查归档状态为何未清"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOnRetryMsgId, text: roOnRetryText })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.messages.find(m => m.id === roOnRetryMsgId)?.state === "failed"
  }, "roOnRetry failed")
  const roOnRetryTicketBefore = (await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId }))
    .tickets.find(tk => tk.title === roOnRetryText.slice(0, 30))!
  assert.equal(roOnRetryTicketBefore.readOnly, true)
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOnRetryMsgId, text: roOnRetryText, retry: true })
  let roOnRetryTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.id === roOnRetryTicketBefore.id)
    if (found?.sessionId && !found.status) { roOnRetryTicket = found; return true }
    return false
  }, "roOnRetry completed")
  assert.equal(roOnRetryTicket.readOnly, true)
  const roOnRetrySession = await workers.journal.read(roOnRetryTicket.sessionId!)
  assert.equal(roOnRetrySession.session.yolo, true)
  assert.equal(modesAtPrompt[1], "read-only")

  // 1c. Normal authorized fix task in the SAME project still inherits yolo=true and workspace-write!
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: "修复归档状态" })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.tickets.some(tk => tk.title.includes("修复") && tk.sessionId && !tk.status)
  }, "normal write task auto-approved and completed")
  assert.equal(modesAtPrompt[2], "workspace-write")

  // Turn project auto-approve OFF. Existing read-only sessions MUST NOT be retroactively mutated!
  await call("_deskfleet/super-agent/settings", { workspaceId: wsId, workerAutoApprove: false })
  assert.equal((await workers.journal.read(roOnTicket.sessionId!)).session.yolo, true)
  assert.equal((await workers.journal.read(roOnRetryTicket.sessionId!)).session.yolo, true)

  // 2a. Auto-approve OFF, direct creation: yolo OFF, mode clamped to read-only, awaits human approval!
  const roOffText = "关闭自动批准后排查转圈原因"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: randomUUID(), text: roOffText })
  let roOffTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.title === roOffText.slice(0, 30))
    if (found?.sessionId && found.status === "attention" && snap.pendingRequests?.some(req => req.ticketId === found.id)) {
      roOffTicket = found
      return true
    }
    return false
  }, "read-only worker with auto-approve OFF awaiting human approval")
  assert.equal(roOffTicket.readOnly, true)
  const roOffSession = await workers.journal.read(roOffTicket.sessionId!)
  assert.equal(roOffSession.session.yolo, undefined)
  assert.equal(roOffSession.permissions[0]!.state, "pending")
  assert.equal(modesAtPrompt[3], "read-only")

  // 2b. Auto-approve OFF, failed creation -> retry: reuses same ticket, yolo OFF, mode clamped to read-only, awaits human approval!
  failNextWorkerCreate = true
  const roOffRetryMsgId = randomUUID()
  const roOffRetryText = "关闭自动批准后重试只读调查"
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOffRetryMsgId, text: roOffRetryText })
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    return snap.messages.find(m => m.id === roOffRetryMsgId)?.state === "failed"
  }, "roOffRetry failed")
  const roOffRetryTicketBefore = (await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId }))
    .tickets.find(tk => tk.title === roOffRetryText.slice(0, 30))!
  assert.equal(roOffRetryTicketBefore.readOnly, true)
  await call("_deskfleet/super-agent/send", { workspaceId: wsId, messageId: roOffRetryMsgId, text: roOffRetryText, retry: true })
  let roOffRetryTicket!: SuperSnapshot["tickets"][number]
  await until(async () => {
    const snap = await call<SuperSnapshot>("_deskfleet/super-agent/snapshot", { workspaceId: wsId })
    const found = snap.tickets.find(tk => tk.id === roOffRetryTicketBefore.id)
    if (found?.sessionId && found.status === "attention" && snap.pendingRequests?.some(req => req.ticketId === found.id)) {
      roOffRetryTicket = found
      return true
    }
    return false
  }, "roOffRetry awaiting human approval")
  assert.equal(roOffRetryTicket.readOnly, true)
  const roOffRetrySession = await workers.journal.read(roOffRetryTicket.sessionId!)
  assert.equal(roOffRetrySession.session.yolo, undefined)
  assert.equal(roOffRetrySession.permissions[0]!.state, "pending")
  assert.equal(modesAtPrompt[4], "read-only")

  assert.deepEqual(modesAtPrompt, ["read-only", "read-only", "workspace-write", "read-only", "read-only"])
})

test("exhausted evidence budget validation feedback guides honest direct answers and active readOnly continuation", async () => {
  for (const extraBatchSize of [1, 13] as const) {
    let calls = 0
    let observedError = ""
    const result = await routeSuperMessage(baseContext("排查能力边界与未验证假设"), {
      evidence: async req => JSON.stringify({ path: req.kind === "read" ? req.path : "ticket", text: "partial clue" }),
      model: async packet => {
        calls++
        if (calls <= 5) {
          return {
            reason: `evidence round ${calls}`,
            actions: [{ kind: "evidence", request: { kind: "read", workspaceId, rootIndex: 0, path: `src/step-${calls}.ts` } }],
          }
        }
        if (calls === 6) {
          assert.equal((packet.evidenceBudget as { exhausted: boolean }).exhausted, true)
          return {
            reason: "try extra read after budget exhausted",
            actions: Array.from({ length: extraBatchSize }, (_, i) => ({
              kind: "evidence",
              request: { kind: "read", workspaceId, rootIndex: 0, path: `src/extra-${i}.ts` },
            })),
          }
        }
        observedError = String(packet.validationError ?? "")
        return {
          reason: "continue matching active readOnly investigation with collected clues",
          actions: [{
            kind: "continue",
            ticketId: "T23",
            prompt: "前台已读 step-1..5，剩余线索请核查跨层工具契约。",
            acceptanceUpdate: "继续只读核查跨层工具契约并回报能力边界。",
          }],
        }
      },
    })
    assert.equal(calls, 7)
    assert.match(observedError, /answer directly only if verified evidence suffices without unverified assumptions/u)
    assert.match(observedError, /continue a single matching active readOnly ticket or create a new readOnly=true ticket/u)
    assert.equal(result.actions[0]?.kind, "continue")
    assert.equal(result.actions[0]?.kind === "continue" && result.actions[0].ticketId, "T23")
  }
})
