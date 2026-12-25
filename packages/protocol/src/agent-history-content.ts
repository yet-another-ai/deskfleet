import type { AgentCommand, AgentEvent, AgentInput, AgentPermission } from "./agent.ts"
import { isSubagentNotification } from "./agent-session-scope.ts"

const chunk = 32 * 1024

// JSONB reorders keys. Emit the same UTF-16 key order and ECMAScript
// numbers as the offline reader, including for integer-like property names
// which JSON.stringify would move to the front of a reconstructed object.
function bodyJson(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(item => item === undefined ? "null" : bodyJson(item)).join(",")}]`
  const fields = value as Record<string, unknown>
  return `{${Object.keys(fields).filter(key => fields[key] !== undefined).toSorted()
    .map(key => `${JSON.stringify(key)}:${bodyJson(fields[key])}`).join(",")}}`
}

/** A page can straddle a UTF-16 surrogate pair. Move both adjacent cuts together. */
function boundary(text: string, offset: number) {
  const before = text.charCodeAt(offset - 1)
  return before >= 0xd800 && before <= 0xdbff && offset < text.length ? offset - 1 : offset
}

function toolTitle(text: string) {
  if (text.length <= 1024) return text
  // Copy the prefix so a retained page cannot keep a large title alive.
  return JSON.parse(JSON.stringify(text.slice(0, boundary(text, 1024)))) as string
}

/** Only the viewer uses this projection. Do not change the durable journal,
 * sync uploads or command replay. Old inputs and tool bodies can be larger
 * than the entire reader, even when requesting a single event. */
export function historyContentPage(event: AgentEvent, index = 0): AgentEvent {
  const serialized = JSON.stringify(event)
  if (serialized.length <= chunk * 2 || event.historyPart && serialized.length <= chunk * 8) return event
  const result = project(event, index)
  if (result && JSON.stringify(result).length <= chunk * 8) return result
  // Uncommon protocol updates and control records can be dominated by
  // arbitrary extension fields. Keep these as inert, pageable detail.
  // Never replay an abbreviated permission or elicitation as an action.
  const payload = event.payload
  const permission = event.kind === "permission" ? payload as AgentPermission : undefined
  const notification = permission?.request ?? ("update" in payload ? payload : undefined)
  const tool = permission?.request.toolCall
  const text = bodyJson(payload)
  const part = chunkText(text, index)
  return {
    sessionId: event.sessionId, seq: event.seq, createdAt: event.createdAt, turnId: event.turnId, runGeneration: event.runGeneration,
    kind: "acp", historyPart: { index, count: part.count, ...(event.kind !== "acp" && { requiresSnapshot: true }) },
    payload: {
      sessionId: notification?.sessionId ?? event.sessionId,
      ...(notification && isSubagentNotification(notification) ? { _meta: { deskfleet: { subagent: true } } } : {}),
      update: {
        sessionUpdate: "tool_call", toolCallId: tool?.toolCallId ?? `history-${event.seq}`,
        title: toolTitle(tool?.title ?? ("update" in payload ? payload.update.sessionUpdate : event.kind)),
        content: [{ type: "content", content: { type: "text", text: part.value } }],
      },
    },
  }
}

function chunkText(text: string, index: number) {
  const count = Math.max(1, Math.ceil(text.length / chunk))
  if (index >= count) throw new Error("History content page out of range")
  // Copy out of the original string so V8 cannot retain it through a slice.
  const part = text.slice(boundary(text, index * chunk), boundary(text, (index + 1) * chunk))
  return { count, value: JSON.parse(JSON.stringify(part)) as string }
}

function project(event: AgentEvent, index: number): AgentEvent | undefined {
  function page(text: string, payload: (part: string) => AgentEvent["payload"]): AgentEvent | undefined {
    // Pick one representation before slicing, even if metadata dwarfs the
    // body. Allow six units per escaped character and 64 for historyPart.
    if (JSON.stringify({ ...event, payload: payload("") }).length + 64 > chunk * 2) return
    const { count, value } = chunkText(text, index)
    return { ...event, payload: payload(value), historyPart: { index, count } }
  }
  const payload = event.payload
  if (event.kind === "input" && "content" in payload && Array.isArray(payload.content)) {
    const input = payload as AgentInput
    const first = input.content[0]
    const text = input.content.length === 1 && first?.type === "text" ? first.text : bodyJson(input.content)
    return page(text, part => ({ ...input, content: [{ type: "text", text: part }] }))
  }
  if (event.kind === "command") {
    const command = payload as AgentCommand
    return { ...event, payload: { ...command, params: {} } }
  }
  if (event.kind !== "acp" || !("update" in payload)) return
  const update = payload.update
  if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "user_message_chunk") {
    const text = update.content.type === "text" ? update.content.text : bodyJson(update.content)
    return page(text, part => ({ ...payload, update: { ...update, content: { type: "text", text: part } } }))
  }
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
    const block = update.content?.length === 1 ? update.content[0] : undefined
    const text = block?.type === "content" && block.content.type === "text" && update.rawInput == null && update.rawOutput == null
      ? block.content.text : !update.content?.length && update.rawInput == null && typeof update.rawOutput === "string"
        ? update.rawOutput : bodyJson(update)
    return page(text, part => {
      const body = {
        toolCallId: update.toolCallId,
        ...(update.status ? { status: update.status } : {}),
        ...(update.kind ? { kind: update.kind } : {}),
        content: [{ type: "content" as const, content: { type: "text" as const, text: part } }],
      }
      return {
        sessionId: payload.sessionId,
        ...(isSubagentNotification(payload) ? { _meta: { deskfleet: { subagent: true } } } : {}),
        update: update.sessionUpdate === "tool_call"
          ? { ...body, sessionUpdate: "tool_call", title: toolTitle(update.title) }
          : { ...body, sessionUpdate: "tool_call_update", ...(update.title != null ? { title: toolTitle(update.title) } : {}) },
      }
    })
  }
}
