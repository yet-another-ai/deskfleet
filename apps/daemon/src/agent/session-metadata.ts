import type { AgentCommand, AgentSessionRecord, AgentSessionUpdate } from "@deskfleet/protocol/agent"
import { requiredString } from "./params.ts"
import { timestamp, type AgentJournal } from "./store.ts"

// Titles, read marks, and viewers describe a Session to people. Changing them
// never starts, stops, or reconfigures its Agent.

const nextSeq = (session: AgentSessionRecord) => String(BigInt(session.lastEventSeq) + 1n)

/** Completes the command with the Session's record, changed only when `change` returns one. */
function updateRecord(journal: AgentJournal, command: AgentCommand, closed: () => boolean, change: (current: AgentSessionRecord) => AgentSessionRecord | undefined): Promise<AgentSessionUpdate> {
  const sessionId = command.sessionId!
  return journal.serial(sessionId, async () => {
    const current = await journal.session(sessionId)
    if (closed()) throw new Error("Agent service is stopping")
    if (current.lifecycle === "deleting") throw new Error("Session deletion is in progress")
    const changed = change(current)
    const result = { session: changed ?? current }
    await journal.commit(current, {
      ...(changed ? { session: changed } : {}),
      command: { ...command, status: "completed", result, completedAt: timestamp() },
      ...(changed ? { events: [journal.event(sessionId, "session", changed, { commandId: command.id })] } : {}),
    })
    return result
  }, { priority: "high" })
}

export function renameSession(journal: AgentJournal, command: AgentCommand, closed: () => boolean): Promise<AgentSessionUpdate> {
  const title = requiredString(command.params.title, "Session title").trim()
  if (!title || title.length > 200 || title.includes("\0")) throw new Error("Session titles must contain between 1 and 200 characters")
  return updateRecord(journal, command, closed, current => ({
    ...current, title, titleCustomized: true, updatedAt: timestamp(), lastEventSeq: nextSeq(current),
  }))
}

export function markSessionRead(journal: AgentJournal, command: AgentCommand, closed: () => boolean): Promise<AgentSessionUpdate> {
  if (command.actor.kind !== "user" || !command.actor.userId) throw new Error("Only a person can mark a Session as read")
  const throughSeq = requiredString(command.params.throughSeq, "read watermark")
  if (!/^(0|[1-9][0-9]*)$/u.test(throughSeq)) throw new Error("Invalid read watermark")
  return updateRecord(journal, command, closed, current => {
    if (BigInt(throughSeq) > BigInt(current.lastEventSeq)) throw new Error("Read watermark exceeds Session history")
    if (BigInt(throughSeq) <= BigInt(current.lastReadSeq ?? "0")) return undefined
    const clearManual = current.markedUnreadSeq !== undefined && BigInt(throughSeq) >= BigInt(current.markedUnreadSeq)
    const session = clearManual
      ? (({ markedUnreadSeq: _cleared, ...rest }) => rest)(current)
      : current
    return { ...session, lastReadSeq: throughSeq, lastEventSeq: nextSeq(current) }
  })
}

export function markSessionUnread(journal: AgentJournal, command: AgentCommand, closed: () => boolean): Promise<AgentSessionUpdate> {
  if (command.actor.kind !== "user" || !command.actor.userId) throw new Error("Only a person can mark a Session as unread")
  return updateRecord(journal, command, closed, current => {
    const completed = current.lastCompletedSeq
    if (!completed || !/^(?:[1-9][0-9]*)$/u.test(completed)) throw new Error("This Session has no completed result to mark unread")
    if (BigInt(completed) > BigInt(current.lastReadSeq ?? "0")) return undefined
    return { ...current, lastReadSeq: String(BigInt(completed) - 1n), markedUnreadSeq: completed, lastEventSeq: nextSeq(current) }
  })
}

export function rememberSessionViewer(journal: AgentJournal, sessionId: string, userId: string, closed: () => boolean): Promise<void> {
  return journal.serial(sessionId, async () => {
    if (closed()) return
    const current = await journal.session(sessionId)
    const seenAt = timestamp()
    const viewers = current.viewers ?? []
    const session = {
      ...current,
      viewers: viewers.some(viewer => viewer.userId === userId)
        ? viewers.map(viewer => viewer.userId === userId ? { userId, seenAt } : viewer)
        : [...viewers, { userId, seenAt }],
      updatedAt: seenAt,
      lastEventSeq: nextSeq(current),
    }
    await journal.commit(current, { session, events: [journal.event(sessionId, "session", session)] })
  })
}
