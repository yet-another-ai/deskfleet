import { digestHistoryPages, MAX_VERIFIED_HISTORY_EVENTS } from "@deskfleet/protocol/agent-history-proof"
import { recordId } from "./params.ts"
import type { AgentJournal } from "./store.ts"

/** Only committed events in this registration may justify skipping a prefix. */
export async function verifySessionHistory(
  journal: Pick<AgentJournal, "session" | "history">,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  const sessionId = recordId(params.sessionId, "Session ID")
  const through = Number(recordId(params.throughSeq, "history cursor"))
  if (through > MAX_VERIFIED_HISTORY_EVENTS) throw new Error("History cursor exceeds the verification limit")
  const digest = params.digest
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) throw new Error("Invalid history digest")
  const session = await journal.session(sessionId)
  if (BigInt(session.lastEventSeq) < BigInt(through)) return false
  const expected = await digestHistoryPages(sessionId, through, (offset, count) => {
    signal.throwIfAborted()
    // Use the same compacted command receipts that history sends to the viewer.
    return journal.history(sessionId, String(offset), count)
  })
  return expected === digest
}
