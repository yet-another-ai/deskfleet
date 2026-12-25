import { expect, test } from "vitest"
import { historyContentPage } from "@deskfleet/protocol/agent-history-content"
import { historyBody } from "./history-content.ts"
import { compactConversationSnapshot, type AgentEvent, type AgentTurn } from "@deskfleet/protocol/agent"
import { agentElicitation, agentEvent, agentInput, agentPermission, agentSnapshot } from "../test/agent.ts"
import { groupTranscript, mergeSessionUnreadKind, projectConversation, sessionCanMarkUnread, sessionIsUnread, sessionUnreadKind, snapshotIsWorking, summarizeTools } from "./agent-conversation.ts"
const update = (seq: number, update: Record<string, unknown>) => agentEvent(seq, "acp", { sessionId: "provider-session", update } as AgentEvent["payload"])
test("reconstructs text around tools without user echoes or mutating the durable journal", () => {
  const input = agentInput({ state: "delivered" })
  const events = [agentEvent(1, "input", input), agentEvent(2, "input", input), update(3, { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } }), update(4, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello " } }), update(5, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "world" } }), update(6, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", status: "pending", rawInput: { path: "a.ts" } }), update(7, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed", rawOutput: "contents" }), update(8, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } })]
  const before = structuredClone(events)
  const snapshot = agentSnapshot(); snapshot.inputs = [input]
  const result = projectConversation(events, snapshot)
  expect(result.map(entry => entry.kind)).toEqual(["input", "message", "tool", "message"])
  expect(result[1]).toMatchObject({ content: [{ type: "text", text: "Hello world" }] })
  expect(result[2]).toMatchObject({ tool: { title: "Read", status: "completed", rawInput: { path: "a.ts" }, rawOutput: "contents" } })
  expect(events).toEqual(before)
})
test("paged tool output keeps its invocation and isolated message fragments keep separate source sequences", () => {
  const body = "x".repeat(80_000)
  const events = [
    update(1, { sessionUpdate: "tool_call", toolCallId: "read", kind: "read", title: "Read report" }),
    update(2, { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", rawOutput: body }),
    update(3, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "start" } }),
    update(4, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: body } }),
    update(5, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "end" } }),
  ]
  const [invocation, message] = projectConversation(events.map(event => historyContentPage(event)), agentSnapshot())
  if (invocation?.kind !== "tool" || message?.kind !== "message") throw new Error("Unexpected conversation")
  expect(invocation.tool).toMatchObject({ toolCallId: "read", kind: "read", title: "Read report", status: "completed" })
  const output = invocation.tool.content?.[0]
  if (output?.type !== "content") throw new Error("Missing output")
  expect(historyBody(output.content)).toMatchObject({ sessionId: "30", seq: "2", count: 3 })
  expect(message.content.map(historyBody)).toEqual([undefined, { sessionId: "30", seq: "4", count: 3 }, undefined])
  expect(events[1]!.payload).toMatchObject({ update: { rawOutput: body } })
})

test("message IDs group interleaved chunks while run generation isolates reused tool IDs", () => {
  const events = [update(1, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "First " } }), update(2, { sessionUpdate: "tool_call", toolCallId: "t1" }), update(3, { sessionUpdate: "agent_message_chunk", messageId: "m1", content: { type: "text", text: "last" } }), { ...update(4, { sessionUpdate: "tool_call", toolCallId: "t1" }), runGeneration: 2 }]
  const result = projectConversation(events, agentSnapshot())
  expect(result).toHaveLength(3)
  expect(result[0]).toMatchObject({ content: [{ text: "First last" }] })
  expect(result[1]!.id).not.toBe(result[2]!.id)
})

test("replays Codex provider terminal metadata with streamed output and exit status", () => {
  const terminalId = "call_command"
  const events = [
    update(1, { sessionUpdate: "tool_call", toolCallId: terminalId, title: "Run checks", kind: "execute", status: "in_progress",
      content: [{ type: "terminal", terminalId }],
      _meta: { terminal_info: { terminal_id: terminalId, cwd: "/workspace" } },
    }),
    update(2, { sessionUpdate: "tool_call_update", toolCallId: terminalId,
      _meta: { terminal_output_delta: { terminal_id: terminalId, data: "\u001b[32m检查" } },
    }),
    update(3, { sessionUpdate: "tool_call_update", toolCallId: terminalId, status: "completed",
      _meta: { terminal_output_delta: { terminal_id: terminalId, data: " passed\u001b[0m\r\n" },
        terminal_exit: { terminal_id: terminalId, exit_code: 0, signal: null } },
    }),
  ]
  const before = structuredClone(events)
  expect(projectConversation(events.slice(0, 2), agentSnapshot())[0]).toMatchObject({ tool: {
    terminals: { [terminalId]: { terminalId, cwd: "/workspace", output: "\u001b[32m检查", status: "running" } },
  } })
  expect(projectConversation(events, agentSnapshot())[0]).toMatchObject({ tool: {
    content: [{ type: "terminal", terminalId }],
    terminals: { [terminalId]: { terminalId, cwd: "/workspace", output: "\u001b[32m检查 passed\u001b[0m\r\n", status: "exited", exitCode: 0, signal: null } },
  } })
  expect(events).toEqual(before)
})

test("terminal output survives tool content updates and isolates reused IDs by tool and run", () => {
  const terminalId = "shared-id"
  const events = [
    update(1, { sessionUpdate: "tool_call", toolCallId: "first", content: [{ type: "terminal", terminalId }],
      _meta: { terminal_output: { terminal_id: terminalId, data: "first\r\n" } },
    }),
    update(2, { sessionUpdate: "tool_call_update", toolCallId: "first", content: null,
      _meta: { terminal_output: { terminal_id: terminalId, data: "last\r\n" } },
    }),
    update(3, { sessionUpdate: "tool_call_update", toolCallId: "first", content: [{ type: "terminal", terminalId }],
      _meta: { terminal_exit: { terminal_id: terminalId, exit_code: null, signal: "SIGTERM" } },
    }),
    update(4, { sessionUpdate: "tool_call", toolCallId: "second", content: [{ type: "terminal", terminalId }],
      _meta: { terminal_output_delta: { terminal_id: terminalId, data: "second" } },
    }),
    { ...update(5, { sessionUpdate: "tool_call", toolCallId: "first", content: [{ type: "terminal", terminalId }],
      _meta: { terminal_info: { terminal_id: terminalId, cwd: "/new-run" } },
    }), runGeneration: 2 },
  ]
  const entries = projectConversation(events, agentSnapshot())
  expect(entries).toHaveLength(3)
  expect(entries[0]).toMatchObject({ tool: { terminals: { [terminalId]: { output: "first\r\nlast\r\n", status: "exited", exitCode: null, signal: "SIGTERM" } } } })
  expect(entries[1]).toMatchObject({ tool: { terminals: { [terminalId]: { output: "second", status: "running" } } } })
  expect(entries[2]).toMatchObject({ tool: { terminals: { [terminalId]: { cwd: "/new-run", output: "", status: "running" } } } })
})

test("client-created ACP terminal references keep using the daemon transcript", () => {
  const events = [update(1, { sessionUpdate: "tool_call", toolCallId: "client-terminal", title: "Run checks",
    content: [{ type: "terminal", terminalId: "daemon-terminal" }], _meta: { unrelated: true },
  })]
  const [entry] = projectConversation(events, agentSnapshot())
  expect(entry).toMatchObject({ kind: "tool", tool: { content: [{ type: "terminal", terminalId: "daemon-terminal" }] } })
  expect(entry?.kind === "tool" && entry.tool.terminals).toBeUndefined()
})

test("read and search output in provider metadata becomes visible text without a daemon terminal", () => {
  const events = [
    update(1, { sessionUpdate: "tool_call", toolCallId: "read", title: "Read file", kind: "read" }),
    update(2, { sessionUpdate: "tool_call_update", toolCallId: "read",
      _meta: { terminal_output_delta: { terminal_id: "read", data: "first line\n" } },
    }),
    update(3, { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed", content: null, rawOutput: { exit_code: 0 },
      _meta: { terminal_output_delta: { terminal_id: "read", data: "last line\n" } },
    }),
  ]
  const [entry] = projectConversation(events, agentSnapshot())
  expect(entry).toMatchObject({ kind: "tool", tool: { kind: "read", content: [
    { type: "content", content: { type: "text", text: "first line\nlast line\n" } },
  ] } })
  expect(entry?.kind === "tool" && entry.tool.terminals).toBeUndefined()
})

test("terminal info restores a provider terminal reference removed by a later content update", () => {
  const events = [
    update(1, { sessionUpdate: "tool_call", toolCallId: "command", kind: "execute",
      _meta: { terminal_info: { terminal_id: "provider-terminal", cwd: "/workspace" } },
    }),
    update(2, { sessionUpdate: "tool_call_update", toolCallId: "command", content: null,
      _meta: { terminal_output: { terminal_id: "provider-terminal", data: "once" }, terminal_output_delta: { terminal_id: "provider-terminal", data: "once" } },
    }),
  ]
  expect(projectConversation(events, agentSnapshot())[0]).toMatchObject({ tool: {
    content: [{ type: "terminal", terminalId: "provider-terminal" }],
    terminals: { "provider-terminal": { output: "once", cwd: "/workspace" } },
  } })
})
test("a steer splits one turn into responses whose bounds meet at the steer and only the last carries the outcome", () => {
  const first = agentInput({ state: "delivered", turnId: "70", actualDelivery: "turn_start", deliveredAt: "2026-10-06T20:00:00Z" })
  const steer = agentInput({ id: "41", state: "delivered", turnId: "70", actualDelivery: "steer", deliveredAt: "2026-10-06T20:01:00Z" })
  const turn = { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "running" as const, startedAt: "2026-10-06T20:00:00Z" }
  const snapshot = agentSnapshot(); snapshot.inputs = [first, steer]; snapshot.turns = [turn]
  const events = [agentEvent(1, "input", first), update(2, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } }), agentEvent(3, "input", steer), update(4, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } })]
  const [, before, , after] = groupTranscript(projectConversation(events, snapshot), snapshot)
  expect(before).toMatchObject({ kind: "response", startedAt: "2026-10-06T20:00:00Z", endedAt: "2026-10-06T20:01:00Z", live: false, last: false })
  expect(after).toMatchObject({ kind: "response", startedAt: "2026-10-06T20:01:00Z", endedAt: undefined, live: true, last: true })
  snapshot.turns = [{ ...turn, state: "completed", endedAt: "2026-10-06T20:02:00Z" }]
  expect(groupTranscript(projectConversation(events, snapshot), snapshot)[3]).toMatchObject({ endedAt: "2026-10-06T20:02:00Z", live: false, last: true })
})
test("a permission attaches to its tool call or stands in for one the provider never announced", () => {
  const snapshot = agentSnapshot(); snapshot.permissions = [agentPermission({ state: "resolved", optionId: "allow" }), agentPermission({ id: "61", request: { ...agentPermission().request, toolCall: { toolCallId: "orphan", title: "Write file" } } })]
  const events = [{ ...update(1, { sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Run checks", kind: "execute" }) }, agentEvent(2, "permission", agentPermission()), agentEvent(3, "permission", snapshot.permissions[1]!)]
  const entries = projectConversation(events, snapshot)
  expect(entries).toMatchObject([{ kind: "tool", tool: { title: "Run checks" }, permission: { id: "60", state: "resolved" } }, { kind: "tool", tool: { title: "Write file" }, permission: { id: "61", state: "pending" } }])
  expect(summarizeTools(groupTranscript(entries, snapshot).flatMap(entry => entry.kind === "response" ? entry.steps : []))).toEqual([{ kind: "execute", count: 1 }, { kind: "other", count: 1 }])
})
test("paged inputs restore original attachments while preserving the final steering decision", () => {
  const submitted = agentInput({ state: "dispatching", requestedDelivery: "steer", content: [
    { type: "text", text: "old prompt ".repeat(300) }, { type: "image", mimeType: "image/png", data: "attachment" },
  ] })
  const delivered = agentInput({ ...submitted, state: "delivered", turnId: "70", actualDelivery: "steer" })
  const snapshot = agentSnapshot()
  snapshot.inputs = [delivered, ...Array.from({ length: 4 }, (_, i) => agentInput({ id: String(i + 41), state: "delivered" }))]
  const compact = compactConversationSnapshot(snapshot)
  const events = [agentEvent(1, "input", submitted), agentEvent(2, "input", delivered)]
  expect(projectConversation(events, compact)).toEqual(projectConversation(events, snapshot))
  expect(compact.inputs[0]!.contentPreview).toBe(true)
  expect(compact.inputs[0]!.content).toHaveLength(1)
})

test("a historical window does not append modern pending inputs or off-page questions", () => {
  const snapshot = agentSnapshot()
  snapshot.session.lastEventSeq = "8"
  snapshot.inputs = [agentInput({ acceptedSeq: "8" })]
  snapshot.permissions = [agentPermission()]
  snapshot.elicitations = [agentElicitation({ state: "resolved" }), agentElicitation({ id: "81" })]
  const compact = compactConversationSnapshot(snapshot)
  const text = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hello" } }
  for (const view of [snapshot, compact]) {
    expect(projectConversation([update(1, text)], view).map(entry => entry.kind)).toEqual(["message"])
  }
  expect(projectConversation([update(8, text)], compact).map(entry => entry.kind)).toEqual(["message", "elicitation", "input"])
})

test("questions retain their original conversation position and use the winning snapshot decision", () => {
  const question = agentElicitation()
  const resolved = agentElicitation({ state: "resolved", response: { action: "accept", content: { target: "staging" } } })
  const snapshot = agentSnapshot(); snapshot.elicitations = [resolved]
  const events = [update(1, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Before" } }), agentEvent(2, "elicitation", question), update(3, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "After" } }), agentEvent(4, "elicitation", resolved)]
  const entries = projectConversation(events, snapshot)
  expect(entries.map(entry => entry.kind)).toEqual(["message", "elicitation", "message"])
  expect(entries[1]).toMatchObject({ id: "elicitation-80", turnId: "70", elicitation: resolved })
  expect(projectConversation([], snapshot)).toEqual([entries[1]])
})
test("unread completion compares durable sequence numbers without losing integer precision", () => {
  expect(sessionIsUnread(undefined)).toBe(false)
  expect(sessionIsUnread({})).toBe(false)
  expect(sessionIsUnread({ lastCompletedSeq: "9" })).toBe(true)
  expect(sessionIsUnread({ lastCompletedSeq: "9", lastReadSeq: "9" })).toBe(false)
  expect(sessionIsUnread({ lastCompletedSeq: "9", lastReadSeq: "10" })).toBe(false)
  expect(sessionIsUnread({ lastCompletedSeq: "9007199254740993", lastReadSeq: "9007199254740992" })).toBe(true)
  expect(sessionCanMarkUnread(undefined)).toBe(false)
  expect(sessionCanMarkUnread({ lastCompletedSeq: "9" })).toBe(false)
  expect(sessionCanMarkUnread({ lastCompletedSeq: "0", lastReadSeq: "0" })).toBe(false)
  expect(sessionCanMarkUnread({ lastCompletedSeq: "9", lastReadSeq: "9" })).toBe(true)
  expect(sessionCanMarkUnread({ lastCompletedSeq: "9", lastReadSeq: "12" })).toBe(true)
  expect(sessionUnreadKind(undefined)).toBe(false)
  expect(sessionUnreadKind({ lastCompletedSeq: "9", lastReadSeq: "9" })).toBe(false)
  expect(sessionUnreadKind({ lastCompletedSeq: "9", lastReadSeq: "8" })).toBe("completed")
  expect(sessionUnreadKind({ lastCompletedSeq: "9", lastReadSeq: "8", markedUnreadSeq: "9" })).toBe("manual")
  expect(sessionUnreadKind({ lastCompletedSeq: "12", lastReadSeq: "8", markedUnreadSeq: "9" })).toBe("completed")
  expect(mergeSessionUnreadKind(false, false)).toBe(false)
  expect(mergeSessionUnreadKind(false, "manual")).toBe("manual")
  expect(mergeSessionUnreadKind("manual", "completed")).toBe("completed")
  expect(mergeSessionUnreadKind("completed", "manual")).toBe("completed")
})

test.each(["starting", "running", "cancelling"] as const)("snapshotIsWorking projects a %s turn", state => {
  const snapshot = agentSnapshot()
  snapshot.turns = [{ id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state, startedAt: "now" }]
  expect(snapshotIsWorking(snapshot)).toBe("working")
})
test("snapshotIsWorking prioritizes pending permissions over pending questions and live turns", () => {
  const snapshot = agentSnapshot()
  snapshot.turns = [{ id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state: "running", startedAt: "now" }]
  snapshot.elicitations = [agentElicitation({ state: "pending" })]
  expect(snapshotIsWorking(snapshot)).toBe("question")
  snapshot.permissions = [agentPermission({ state: "pending" })]
  expect(snapshotIsWorking(snapshot)).toBe("permission")
  snapshot.permissions = [agentPermission({ state: "resolved", optionId: "allow" })]
  expect(snapshotIsWorking(snapshot)).toBe("question")
  snapshot.elicitations = [agentElicitation({ state: "resolved", response: { action: "accept", content: {} } })]
  expect(snapshotIsWorking(snapshot)).toBe("working")
})
test.each(["completed", "cancelled", "interrupted", "failed"] as const)("snapshotIsWorking is false for a %s turn", state => {
  const snapshot = agentSnapshot()
  const turn: AgentTurn = { id: "70", sessionId: "30", initialInputId: "40", dispatchCommandId: "50", runGeneration: 1, state, startedAt: "now", endedAt: "now" }
  snapshot.turns = [turn]
  expect(snapshotIsWorking(snapshot)).toBe(false)
})
test("snapshotIsWorking ignores missing snapshots and idle sessions", () => {
  expect(snapshotIsWorking(undefined)).toBe(false)
  expect(snapshotIsWorking(null)).toBe(false)
  expect(snapshotIsWorking(agentSnapshot())).toBe(false)
})
