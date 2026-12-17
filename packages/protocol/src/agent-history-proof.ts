import type { AgentEvent } from "./agent.ts"

// Bound verification by both the conversation cache's UTF-16 budget and the
// number of journal reads, even if a client supplies an arbitrary cursor.
export const MAX_VERIFIED_HISTORY_EVENTS = 100_000
const maxCharacters = 16 * 1024 * 1024
const batchSize = 200

// Rust and JS can emit the same JSON object in different key orders. Never
// use locale-sensitive ordering or change the order of an array.
function sortedKeys(_key: string, value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, record[key]]))
}

/** Chain fixed-size batches so the daemon only needs one page in memory. */
export async function digestHistoryPages(
  sessionId: string,
  length: number,
  read: (offset: number, count: number) => readonly AgentEvent[] | Promise<readonly AgentEvent[]>,
  afterSeq = "0",
): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || !Number.isSafeInteger(length) || length < 1 || length > MAX_VERIFIED_HISTORY_EVENTS) return
  if (!/^(?:0|[1-9][0-9]{0,18})$/u.test(afterSeq)) return
  const after = BigInt(afterSeq)
  const utf8 = new TextEncoder()
  let remaining = maxCharacters
  let digest = "deskfleet/agent-history/v1"
  for (let offset = 0; offset < length; offset += batchSize) {
    const count = Math.min(batchSize, length - offset)
    const page = await read(offset, count)
    if (page.length !== count) return
    const lines = [digest]
    for (let index = 0; index < count; index++) {
      const event = page[index]
      if (!event || event.sessionId !== sessionId || event.seq !== String(after + BigInt(offset + index + 1))) return
      const line = JSON.stringify(event, sortedKeys)
      remaining -= line.length
      if (remaining < 0) return
      lines.push(line)
    }
    const hash = await subtle.digest("SHA-256", utf8.encode(lines.join("\n")))
    digest = Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, "0")).join("")
  }
  return digest
}

/** An unreadable or unverifiable cache entry can still fall back to full history. */
export async function conversationDigest(sessionId: string, events: readonly AgentEvent[], afterSeq = "0"): Promise<string | undefined> {
  return digestHistoryPages(sessionId, events.length, (offset, count) => events.slice(offset, offset + count), afterSeq)
    .catch(() => undefined)
}
