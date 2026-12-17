import assert from "node:assert/strict"
import { test } from "node:test"
import type { AgentEvent, AgentInput, AgentSnapshot, AgentTurn } from "@deskfleet/protocol/agent"
import { WorkerFeedbackAttribution } from "./feedback-attribution.ts"
import type { SuperUserState } from "./state.ts"

function state(inputId: string, deliveredTurnId?: string): SuperUserState {
  return {
    rooms: [{
      workspaceId: "w", provider: "codex", messages: [], recentTicketIds: [],
      tickets: [{
        id: "ticket", title: "t", scope: "t", summary: "", provider: "codex",
        sessionId: "s", status: "working", updatedAt: "now",
      }],
    }],
    intents: [{
      id: "intent", roomId: "w", messageId: "message", ticketId: "ticket", actor: { kind: "user" },
      operation: "submit", prompt: "work", provider: "codex", sessionId: "s", inputId, deliveredTurnId,
      createId: "create", submitId: "submit", phase: "sent",
    }],
  }
}

function turn(n: number): AgentTurn {
  return {
    id: `t${n}`, initialInputId: `initial${n}`, sessionId: "s", runGeneration: 1,
    dispatchCommandId: "dispatch", startedAt: "now", state: "completed",
  }
}

function input(n: number, turnId?: string): AgentInput {
  return {
    id: `i${n}`, turnId, sessionId: "s", submissionCommandId: "submit", author: { kind: "user" },
    content: [], acceptedSeq: String(n + 1), state: turnId ? "delivered" : "dispatching",
    requestedDelivery: "steer", actualDelivery: turnId ? "steer" : undefined, createdAt: "now",
  }
}

function snapshot(seq: number, turns: AgentTurn[], inputs: AgentInput[]): AgentSnapshot {
  return {
    session: {
      id: "s", title: "s", workspaceId: "w", provider: "codex", context: "directory", lifecycle: "ready",
      archiveState: "active", createdAt: "now", updatedAt: "now", lastEventSeq: String(seq),
    },
    runs: [], turns, inputs, permissions: [], elicitations: [],
  }
}

function event(seq: number, payload: AgentTurn | AgentInput): AgentEvent {
  return { sessionId: "s", seq: String(seq), kind: "initialInputId" in payload ? "turn" : "input", payload, createdAt: "now" }
}

test("restoring long journals never recreates evicted manual turns from their inputs", () => {
  const a = new WorkerFeedbackAttribution()
  for (const count of [64, 65, 500, 500]) {
    const turns = Array.from({ length: count }, (_, i) => turn(i))
    a.observeSnapshot(snapshot(count * 2, turns, turns.map((t, i) => input(i, t.id))))
    assert.equal(a.resolve(state("unrelated"), "s", "t0").status, "unmatched")
    assert.equal(a.resolve(state("initial0"), "s", "t0").status, count === 64 ? "matched" : "unmatched")
    assert.equal(a.resolve(state(`initial${count - 64}`), "s", `t${count - 64}`).status, "matched")
  }
  assert.equal(a.resolve(state("i371"), "s", "t371").status, "unmatched")
  assert.equal(a.resolve(state("i372"), "s", "t372").status, "matched")
})

test("steering input eviction preserves initial ownership and explicit receipts on completed turns", () => {
  const a = new WorkerFeedbackAttribution()
  const inputs = Array.from({ length: 128 }, (_, i) => input(i, "t1"))
  a.observeSnapshot(snapshot(129, [turn(1)], inputs))
  assert.equal(a.resolve(state("i0"), "s", "t1").status, "matched")
  a.observeEvent(event(130, input(128, "t1")))
  assert.equal(a.resolve(state("i0"), "s", "t1").status, "unmatched")
  assert.equal(a.resolve(state("i1"), "s", "t1").status, "matched")
  assert.equal(a.resolve(state("initial1"), "s", "t1", "manual").status, "matched")
  assert.equal(a.resolve(state("i0", "t1"), "s", "t1").status, "matched")
})

test("replaying expired live events cannot displace retained turn and input bindings", () => {
  const a = new WorkerFeedbackAttribution()
  for (let i = 0; i < 128; i++) {
    a.observeEvent(event(i * 2 + 1, turn(i)))
    a.observeEvent(event(i * 2 + 2, input(i, `t${i}`)))
  }
  a.observeEvent(event(257, input(0, "t1")))
  a.observeEvent(event(258, input(0, "t2")))
  a.observeEvent(event(259, turn(128)))
  a.observeEvent(event(260, input(128, "t128")))
  a.observeEvent(event(1, turn(0)))
  a.observeEvent(event(257, input(0, "t1")))
  assert.equal(a.resolve(state("initial0"), "s", "t0").status, "unmatched")
  assert.equal(a.resolve(state("i0"), "s", "t1").status, "unmatched")
  assert.equal(a.resolve(state("initial65"), "s", "t65").status, "matched")
  assert.equal(a.resolve(state("i1"), "s", "t1").status, "matched")
})

test("live bindings can precede turns and move without stale events or snapshots undoing the move", () => {
  const a = new WorkerFeedbackAttribution()
  const request = state("i1")
  a.observeEvent(event(2, { ...input(1, "t1"), actualDelivery: undefined }))
  assert.equal(a.resolve(request, "s", "t1").status, "matched")
  a.observeEvent(event(3, turn(1)))
  a.observeEvent(event(4, input(1, "t2")))
  a.observeSnapshot(snapshot(3, [turn(1)], [input(1, "t1")]))
  a.observeEvent(event(2, input(1, "t1")))
  assert.equal(a.resolve(request, "s", "t1").status, "unmatched")
  assert.equal(a.resolve(request, "s", "t2").status, "matched")
  a.observeSnapshot(snapshot(5, [turn(1), turn(2)], [input(1, "t2")]))
  a.observeEvent(event(4, input(1, "t1")))
  assert.equal(a.resolve(request, "s", "t1").status, "unmatched")
  assert.equal(a.resolve(request, "s", "t2").status, "matched")
})

test("live receipts crossing a new turn still reconcile after restoring a full journal", () => {
  const a = new WorkerFeedbackAttribution()
  const turns = Array.from({ length: 65 }, (_, i) => turn(i))
  a.observeSnapshot(snapshot(130, turns, turns.map((t, i) => input(i, t.id))))
  const request = state("i65")
  assert.equal(a.resolve(request, "s", "t0", undefined, 130n).status, "unmatched")
  assert.equal(a.resolve(request, "s", "t65", undefined, 133n).status, "pending")
  a.observeEvent(event(131, input(65)))
  assert.equal(a.resolve(request, "s", "t65").status, "pending")
  a.observeEvent(event(132, input(65, "t65")))
  assert.equal(a.resolve(request, "s", "t65", undefined, 133n).status, "matched")
  a.observeEvent(event(133, turn(65)))
  assert.equal(a.resolve(request, "s", "t65").status, "matched")
  assert.equal(a.resolve(state("unrelated"), "s", "t65").status, "unmatched")
  assert.equal(a.resolve(request, "another-session", "t65").status, "unmatched")
  a.observeEvent(event(134, input(66)))
  assert.equal(a.resolve(state("i66"), "s", "t66").status, "pending")
  a.observeEvent(event(135, { ...input(66), state: "withdrawn" }))
  assert.equal(a.resolve(state("i66"), "s", "t66").status, "unmatched")
})
