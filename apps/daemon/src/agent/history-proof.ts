import { digestHistoryPages, MAX_VERIFIED_HISTORY_EVENTS } from "@deskfleet/protocol/agent-history-proof"
import { recordId } from "./params.ts"
import type { AgentJournal } from "./store.ts"

/** Only committed events in this registration may justify reusing a cached range. */
export async function verifySessionHistory(
  journal: Pick<AgentJournal, "session" | "history">,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<boolean> {
  const sessionId = recordId(params.sessionId, "Session ID")
  const throughSeq = recordId(params.throughSeq, "history cursor")
  const afterSeq = params.afterSeq === undefined || params.afterSeq === "0" ? "0" : recordId(params.afterSeq, "history cursor")
  if (throughSeq.length > 19 || afterSeq.length > 19) throw new Error("Invalid history cursor")
  const after = BigInt(afterSeq)
  const through = BigInt(throughSeq)
  const length = through - after
  if (length <= 0n || length > MAX_VERIFIED_HISTORY_EVENTS) throw new Error("Invalid history cursor range")
  const digest = params.digest
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest)) throw new Error("Invalid history digest")
  const session = await journal.session(sessionId)
  if (BigInt(session.lastEventSeq) < through) return false
  const expected = await digestHistoryPages(sessionId, Number(length), (offset, count) => {
    signal.throwIfAborted()
    // Use the same compacted command receipts that history sends to the viewer.
    return journal.history(sessionId, String(after + BigInt(offset)), count)
  }, afterSeq)
  return expected === digest
}
