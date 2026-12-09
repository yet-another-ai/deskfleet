import { z } from "zod"
import type { SessionOrigin } from "./agent.ts"

export type SessionRefTarget =
  | { kind: "session"; sessionId: string; machineId?: string; entryId?: string }
  | { kind: "owner_agent"; sessionId: string; machineId?: string }

const sessionOriginSchema = z.strictObject({
  kind: z.enum(["delegated", "fork"]),
  sessionId: z.string().trim().min(1).max(256),
  machineId: z.string().trim().min(1).max(256).optional(),
  ownerAgent: z.boolean().optional(),
  sourceSeq: z.string().regex(/^(?:0|[1-9][0-9]*)$/u).optional(),
})

const referencedSessionSchema = z.object({
  kind: z.literal("session"),
  originId: z.string().trim().min(1),
  workspaceId: z.string().trim().min(1),
  sessionId: z.string().trim().min(1),
  title: z.string().trim().optional(),
})

function decodeSegment(raw: string): string | undefined {
  try {
    const value = decodeURIComponent(raw).trim()
    return value && !value.includes("/") && !value.includes("\\") ? value : undefined
  } catch { return undefined }
}

export function parseSessionReferenceUri(raw: string): SessionRefTarget | undefined {
  if (!/^deskfleet:\/\//iu.test(raw)) return undefined
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  const parts = [url.hostname.toLowerCase(), ...url.pathname.split("/").filter(Boolean)]
  const entryId = url.searchParams.get("entry")?.trim() || undefined
  const [a, b, c, d, e] = parts.map((segment, index) => index === 0 ? segment : decodeSegment(segment))
  if (parts.length === 2 && a === "sessions" && b) return { kind: "session", sessionId: b, entryId }
  if (parts.length === 3 && a === "owner-agent" && b?.toLowerCase() === "sessions" && c) return { kind: "owner_agent", sessionId: c }
  if (parts.length === 4 && a === "machines" && b && c?.toLowerCase() === "sessions" && d) return { kind: "session", machineId: b, sessionId: d, entryId }
  if (parts.length === 5 && a === "machines" && b && c?.toLowerCase() === "owner-agent" && d?.toLowerCase() === "sessions" && e) return { kind: "owner_agent", machineId: b, sessionId: e }
  return undefined
}

export function parseReferencedSessionBlock(text: string): { target: Extract<SessionRefTarget, { kind: "session" }>; title?: string } | undefined {
  const prefix = "Referenced DeskFleet Session: "
  const lineEnd = text.startsWith(prefix) ? text.indexOf("\n") : -1
  if (lineEnd < 0 || text[lineEnd - 1] !== ".") return undefined
  let parsed: unknown
  try { parsed = JSON.parse(text.slice(prefix.length, lineEnd - 1)) } catch { return undefined }
  const result = referencedSessionSchema.safeParse(parsed)
  return result.success ? { target: { kind: "session", sessionId: result.data.sessionId }, title: result.data.title || undefined } : undefined
}

export function validateSessionOrigin(value: unknown): SessionOrigin {
  const result = sessionOriginSchema.safeParse(value)
  if (!result.success) throw new Error("Invalid Session origin")
  if (result.data.ownerAgent === false) delete result.data.ownerAgent
  return result.data
}
