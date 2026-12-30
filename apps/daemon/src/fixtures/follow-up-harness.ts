import assert from "node:assert/strict"
import type { TestContext } from "node:test"
import { openInMemoryCatalog } from "@deskfleet/native"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { BackendAgent } from "../../../../scripts/fixtures/backend-agent.ts"
import type { AgentActor } from "@deskfleet/protocol/agent"
import type { ScheduleRun, ScheduledTask } from "@deskfleet/protocol/schedule"
import { AgentProviders } from "../providers/providers.ts"
import { AgentSessions } from "../agent/sessions.ts"
import { DaemonCatalog } from "../machine/catalog.ts"
import { TestAgentQuotas } from "./agent-quotas.ts"
import { MachineOperations } from "../machine/operations.ts"
import { ProviderSetup } from "../providers/setup.ts"
import { ScheduledTasks } from "../schedules/scheduled-tasks.ts"
import type { FollowUpAuthReceipt } from "@deskfleet/protocol/super-agent-follow-up"
import { LocalFollowUpStore } from "../super-agent/follow-up-store.ts"
import { SuperFollowUpService } from "../super-agent/follow-up.ts"
import { type SuperDecisionModel } from "../super-agent/router.ts"
import type { ScheduleCommandHost } from "../super-agent/schedule.ts"
import { SuperAgentService, type SuperUserState } from "../super-agent/service.ts"
import { LocalSuperStore } from "../super-agent/store.ts"
import type { TriageModel } from "../super-agent/triage.ts"
import { superWorkspaces } from "../super-agent/workspaces.ts"
import { TerminalSessions } from "../terminals/terminals.ts"

export async function openTestFollowUpStore(t: TestContext) {
  const catalog = await openInMemoryCatalog("follow-up")
  const store = new LocalFollowUpStore(catalog)
  t.after(async () => {
    await store.close()
    await catalog.close()
  })
  await store.init()
  return store
}

export async function eventually<T>(
  read: () => Promise<T>,
  ready: (value: T) => boolean,
  timeoutMs = 12_000,
  describe?: (value: T) => string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await read()
    if (ready(value)) return value
    if (Date.now() >= deadline) assert.fail(describe?.(value) ?? "Timed out waiting for expected state")
    await delay(15)
  }
}

export type ScriptedEvent =
  | { kind: "text"; text: string; phase?: "commentary" | "final_answer"; purpose?: "ack" | "activity" | "milestone" | "final_answer"; messageId?: string }
  | { kind: "tool"; title: string }

export interface ScriptedPlan {
  events?: ScriptedEvent[]
  text?: string
  error?: string
  onStarted?: () => void
  waitFor?: () => Promise<void>
}

export function makeAcpToolBackend(planFor: (prompt: string) => ScriptedPlan) {
  const backend = new BackendAgent()
  const baseConnect = backend.connect.bind(backend)
  backend.connect = async (config, client) => {
    const conn = await baseConnect(config, client)
    return {
      ...conn,
      prompt: async params => {
        const promptText = params.prompt.flatMap(b => b.type === "text" ? [b.text] : []).join("\n")
        const plan = planFor(promptText)
        plan.onStarted?.()
        if (plan.waitFor) await plan.waitFor()
        if (plan.error) throw new Error(plan.error)
        if (plan.events) {
          for (const step of plan.events) {
            if (step.kind === "tool") {
              const toolCallId = `tc-${randomUUID()}`
              await client.onUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call",
                  toolCallId,
                  title: step.title,
                  kind: "read",
                  status: "in_progress",
                },
              })
              await client.onUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "tool_call_update",
                  toolCallId,
                  title: step.title,
                  status: "completed",
                },
              })
            } else {
              const deskfleetMeta: Record<string, unknown> = {}
              if (step.phase) deskfleetMeta.phase = step.phase
              if (step.purpose) deskfleetMeta.purpose = step.purpose
              await client.onUpdate({
                sessionId: params.sessionId,
                update: {
                  sessionUpdate: "agent_message_chunk",
                  ...(step.messageId ? { messageId: step.messageId } : {}),
                  content: { type: "text", text: step.text },
                  ...(Object.keys(deskfleetMeta).length ? { _meta: { deskfleet: deskfleetMeta } } : {}),
                },
              })
            }
          }
        } else if (plan.text !== undefined && plan.text.length > 0) {
          await client.onUpdate({
            sessionId: params.sessionId,
            update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: plan.text } },
          })
        }
        return { stopReason: "end_turn" }
      },
    }
  }
  return backend
}

export type FollowUpHarness = Awaited<ReturnType<typeof openHarness>>

// Directory runs in the same Workspace dispatch serially. Give each occurrence its
// own stall deadline, and require completion of that exact occurrence.
export async function runDueSchedules(h: FollowUpHarness, tasks: Pick<ScheduledTask, "id" | "nextRunAt">[]) {
  h.schedules.start()
  for (const { id, nextRunAt } of tasks) {
    assert.ok(nextRunAt)
    await eventually(
      async () => h.schedules.inspectTask(id)!.task.runs.find(run => run.scheduledFor === nextRunAt),
      run => run?.state === "completed",
      undefined,
      run => `Schedule ${id} due ${nextRunAt}: ${run?.state ?? "not dispatched"} ${run?.error ?? ""}`,
    )
  }
}

export async function runToCompletion(h: FollowUpHarness, scheduleId: string, actor: AgentActor): Promise<ScheduleRun> {
  const { id } = await h.operations.handle("scheduleRun", { scheduleId }, actor) as ScheduleRun
  const current = () => h.schedules.inspectTask(scheduleId)?.task.runs.find(run => run.id === id)
  const result = await new Promise<ScheduleRun>((resolve, reject) => {
    const timeout = setTimeout(() => {
      unsubscribe()
      reject(new Error(`Schedule run ${id} still pending: ${JSON.stringify(current())}`))
    }, 12_000)
    const check = () => {
      const run = current()
      if (!run || run.state === "claimed" || run.state === "running") return
      clearTimeout(timeout)
      unsubscribe()
      resolve(run)
    }
    const unsubscribe = h.schedules.onChanged(check)
    check()
  })
  assert.equal(result.state, "completed", `Schedule run ${id} ${result.state}: ${result.error}`)
  return result
}

/** Exercise the real scheduler and its 50-run retention limit. Only the middle Workers
 * replay the first paused result, avoiding repeated provider startup and journal commits. */
export async function fillPausedHistory(h: FollowUpHarness, task: ScheduledTask, actor: AgentActor, count: number) {
  const first = await runToCompletion(h, task.id, actor)
  const snapshot = await h.agents.journal.read(first.sessionId!)
  const input = snapshot.inputs.find(item => item.id === first.inputId)!
  const turn = snapshot.turns.find(item => item.id === first.turnId)!
  const handle = h.agents.handle
  const read = h.agents.journal.read
  try {
    for (let i = 1; i < count - 1; i++) {
      const sessionId = randomUUID()
      const inputId = randomUUID()
      const turnId = randomUUID()
      h.agents.handle = async (method, value, who) => {
        const params = value as Record<string, unknown>
        if (method === "_deskfleet/session/create" && params.workspaceId === task.workspaceId && params.title === task.title) {
          return { session: { id: sessionId, lifecycle: "ready" } }
        }
        if (method === "_deskfleet/input/submit" && params.sessionId === sessionId) return { sessionId, inputId }
        return handle.call(h.agents, method, value, who)
      }
      h.agents.journal.read = async id => id !== sessionId ? read.call(h.agents.journal, id) : {
        ...snapshot,
        session: { ...snapshot.session, id },
        inputs: [{ ...input, id: inputId, sessionId, turnId }],
        turns: [{ ...turn, id: turnId, sessionId, initialInputId: inputId, endedAt: new Date().toISOString() }],
      }
      await runToCompletion(h, task.id, actor)
    }
  } finally {
    h.agents.handle = handle
    h.agents.journal.read = read
  }
  await runToCompletion(h, task.id, actor)
}

interface HarnessOptions {
  /** The scheduler can recover before either store, before subscriptions load,
   * with explicit subscriptions, or with the full takeover policy. */
  startup?: "schedulerFirst" | "reconcile" | "explicit" | "takeover"
  openCatalog?: Parameters<DaemonCatalog["init"]>[0]
  quotas?: TestAgentQuotas
  backend?: BackendAgent
  model?: SuperDecisionModel
  interactive?: boolean
  triageModel?: (userId: string) => TriageModel | undefined
  scheduleAuthorize?: (actor: AgentActor) => Promise<AgentActor>
  followUpAuthorize?: (actor: AgentActor) => Promise<AgentActor>
  workspaces?: (userId: string) => Promise<{ id: string; name: string; roots: string[] }[]>
  now?: () => Date
  retryBaseMs?: number
  retryMaxMs?: number
  historyPageSize?: number
  historyMaxPages?: number
  stallThresholdMs?: number
  stallCheckIntervalMs?: number
}

/** A temporary SQLite catalog with the real scheduler, Worker journal and a scripted ACP provider. */
export async function openHarness(directory: string, options: HarnessOptions = {}) {
  const startup = options.startup ?? "takeover"
  const takeover = startup === "takeover"
  const catalog = new DaemonCatalog(directory)
  await catalog.init(options.openCatalog)
  const backend = options.backend ?? new BackendAgent()
  const providers = new AgentProviders(directory, backend)
  await providers.init()
  const quotas = options.quotas ?? new TestAgentQuotas()
  const agents = new AgentSessions(catalog, catalog.native, backend, providers, undefined, undefined, quotas)
  await agents.init()
  const terminals = new TerminalSessions({ directory: join(directory, "terminals") })
  await terminals.init()
  const setup = new ProviderSetup(terminals, { directory })
  const scheduleAuth = options.scheduleAuthorize ?? (async actor => actor)
  const followUpAuth = options.followUpAuthorize ?? scheduleAuth
  const superStore = new LocalSuperStore<SuperUserState>(catalog.native)
  if (startup !== "schedulerFirst") await superStore.init()
  const followUpStore = new LocalFollowUpStore(catalog.native)
  const preload = takeover || startup === "explicit"
  if (preload) await followUpStore.init()
  const isActive = (uid: string) => {
    const auth = followUpStore.getAuth(uid)
    return !!auth && !auth.globalDisabled && (!takeover || auth.takeoverAllSessions === true) && Object.values(auth.grants).some(g => g.enabled)
  }
  const schedules = new ScheduledTasks(directory, {
    agents, catalog, providers, authorize: scheduleAuth, now: options.now,
    isSubscribed: !preload ? undefined : (scheduleId, ownerUserId) => {
      const sources = followUpStore.listSources().filter(src => src.sourceKind === "schedule" && src.sourceId === scheduleId)
      if (sources.some(src => src.state.enabled && !src.state.pausedReason && isActive(src.userId))) return true
      return takeover && !!ownerUserId && isActive(ownerUserId) && !sources.some(src => src.userId === ownerUserId)
    },
    shouldEmitCreated: takeover ? isActive : undefined,
  })
  await schedules.init()
  const operations = new MachineOperations({ agents, catalog, providers, terminals, setup, schedules, capabilities: async () => ({ displays: [], audio: false }) })
  if (startup === "schedulerFirst") await superStore.init()
  const ws = superWorkspaces(catalog, directory)
  let frontDesk: SuperAgentService | undefined
  const followUp = new SuperFollowUpService({
    followUpStore, superStore, agents, schedules, authorize: followUpAuth,
    workspaces: options.workspaces ?? ws.workspaces,
    historyCatalog: takeover ? ws.historyCatalog : undefined,
    onCatalogChanged: takeover ? listener => catalog.onChange(() => listener()) : undefined,
    triageModel: options.triageModel,
    onRoomChanged: takeover ? (uid, wid, sourceId) => frontDesk?.notifySnapshotDirty(uid, wid, sourceId) : undefined,
    isInteractiveBusy: options.interactive ? (uid, wid) => frontDesk?.isInteractiveBusy(uid, wid) ?? false : undefined,
    now: options.now,
    retryBaseMs: options.retryBaseMs ?? (takeover ? 60_000 : undefined),
    retryMaxMs: options.retryMaxMs ?? (takeover ? 60_000 : undefined),
    historyPageSize: options.historyPageSize,
    historyMaxPages: options.historyMaxPages,
    stallThresholdMs: options.stallThresholdMs,
    stallCheckIntervalMs: options.stallCheckIntervalMs ?? (takeover ? 0 : undefined),
  })
  const scheduleHost: ScheduleCommandHost = {
    handleSchedule: (method, params, actor) => operations.handle(method, params, actor),
    listSchedules: () => schedules.snapshot(),
    subscribeSchedule: params => followUp.subscribeSchedule(params).then(() => {}),
    setAdoptAllSchedules: takeover ? (enabled, actor, opts) => followUp.setAdoptAllSchedules(enabled, actor, opts) : undefined,
    isFollowUpAuthorized: uid => takeover ? followUp.isTakeoverActive(uid) : followUp.isAuthorized(uid),
    getScheduleSubscription: (uid, wid, sid) => followUp.getScheduleSubscription(uid, wid, sid),
    listScheduleRuns: async (uid, wid, sid, limit) => (await followUp.listRuns({ userId: uid, workspaceId: wid, sourceKind: "schedule", sourceId: sid, limit })).runs,
    getScheduleRun: takeover ? (uid, wid, sid, runId) => followUp.getScheduleRun(uid, wid, sid, runId) : undefined,
  }
  frontDesk = new SuperAgentService({
    registration: () => ({ teamId: "team-1", machineId: "machine-1" }),
    coordinatorOptions: async () => ({ models: [], defaultReasoningEfforts: [] }),
    coordinatorModel: () => options.model ?? (async () => ({ reason: "default", actions: [{ kind: "answer", text: "ok" }] })),
    agents, store: superStore, followUp, schedules: scheduleHost, authorize: followUpAuth,
    providers: () => providers.metadata().providers, ...ws,
  })
  await followUp.init()
  await frontDesk.init()
  return {
    catalog, providers, agents, schedules, operations, superStore, followUpStore, followUp, frontDesk,
    enableAuth: (actor: AgentActor, installationId: string, opts?: { takeoverAllSessions?: boolean; deviceLabel?: string }) =>
      frontDesk.handle("_deskfleet/super-agent/followUpAuth", {
        action: "enable",
        installationId,
        deviceLabel: opts?.deviceLabel ?? installationId,
        takeoverAllSessions: opts?.takeoverAllSessions ?? true,
      }, actor) as Promise<FollowUpAuthReceipt>,
    disableAuth: (actor: AgentActor, installationId: string) =>
      frontDesk.handle("_deskfleet/super-agent/followUpAuth", { action: "disable", installationId }, actor) as Promise<FollowUpAuthReceipt>,
    setTakeover: (actor: AgentActor, enabled: boolean, installationId?: string) =>
      enabled
        ? frontDesk.handle("_deskfleet/super-agent/followUpAuth", {
            action: "enable",
            installationId: installationId ?? "inst-default",
            deviceLabel: installationId ?? "inst-default",
            takeoverAllSessions: true,
          }, actor) as Promise<FollowUpAuthReceipt>
        : frontDesk.handle("_deskfleet/super-agent/followUpAuth", {
            action: "configure",
            takeoverAllSessions: false,
          }, actor) as Promise<FollowUpAuthReceipt>,
    async close() {
      await followUp.close()
      await frontDesk.close()
      await schedules.close()
      await agents.close()
      await terminals.close()
      await superStore.close()
      await catalog.close()
    },
  }
}
