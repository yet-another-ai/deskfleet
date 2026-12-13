import type { SessionRefTarget } from "@deskfleet/protocol/session-reference"
import type { ConversationTool } from "./agent-conversation.ts"
import { inputRecord, parseMcpToolCall } from "./remote-mcp-tool.ts"

const TOOL_NAMES = ["deskfleet_session_create", "deskfleet_remote_session_create", "deskfleet_session_send", "deskfleet_remote_session_send"] as const

export interface SessionMcpToolCall {
  action: "create" | "send"
  remote: boolean
  machineId?: string
  provider?: string
  title?: string
  prompt?: string
  delivery?: "backlog" | "steer"
  target?: Extract<SessionRefTarget, { kind: "session" }>
  isError: boolean
}

const nonEmpty = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value.trim() : undefined

function findSession(value: unknown): { sessionId: string; title?: string } | undefined {
  if (Array.isArray(value)) return value.map(findSession).find(Boolean)
  const obj = inputRecord(value)
  if (!obj) return undefined
  const session = inputRecord(obj.session)
  const receipt = inputRecord(obj.delegationReceipt)
  const sessionId = nonEmpty(session?.id) ?? nonEmpty(receipt?.sessionId) ?? nonEmpty(obj.sessionId)
  if (sessionId) return { sessionId, title: nonEmpty(session?.title) }
  return findSession(obj.result ?? obj.content ?? (obj.type === "text" ? obj.text : undefined))
}

export const isSessionMcpTool = (tool: ConversationTool): boolean => parseMcpToolCall(tool, TOOL_NAMES) !== undefined

export function sessionMcpTool(tool: ConversationTool): SessionMcpToolCall | undefined {
  const parsed = parseMcpToolCall(tool, TOOL_NAMES)
  if (!parsed) return undefined

  const { name, args } = parsed
  const remote = name.includes("_remote_")
  const action = name.endsWith("_create") ? "create" : "send"
  const machineId = nonEmpty(args.machineId)
  const provider = action === "create" ? nonEmpty(args.provider) : undefined
  const inputSessionId = action === "send" ? nonEmpty(args.sessionId) : undefined
  const prompt = nonEmpty(args.prompt)
  if ((remote && !machineId) || (action === "create" && !provider) || (action === "send" && (!inputSessionId || !prompt))) return undefined

  const output = inputRecord(tool.rawOutput)
  const result = inputRecord(output?.result) ?? output
  const found = findSession(tool.rawOutput) ?? findSession(tool.content)
  const sessionId = inputSessionId ?? found?.sessionId
  const delivery = action === "send" ? (nonEmpty(args.delivery) === "steer" ? "steer" : "backlog") : undefined
  return {
    action, remote, machineId, provider, prompt, delivery,
    title: (action === "create" ? nonEmpty(args.title) : undefined) ?? found?.title,
    target: sessionId ? { kind: "session", machineId, sessionId } : undefined,
    isError: tool.status === "failed" || result?.isError === true || output?.error != null,
  }
}
