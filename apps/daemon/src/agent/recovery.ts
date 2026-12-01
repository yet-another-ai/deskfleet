import type { AgentSnapshot } from "@deskfleet/protocol/agent"
import { liveTurn, sessionIdPages, timestamp, type AgentJournal } from "./store.ts"

async function readRecoveryPage(journal: AgentJournal, ids: string[], failures: Map<string, unknown>): Promise<AgentSnapshot[]> {
  try {
    return await journal.readMany(ids)
  } catch {
    const snapshots: AgentSnapshot[] = []
    for (const id of ids) {
      try { snapshots.push(await journal.read(id)) }
      catch (error) { failures.set(id, error) }
    }
    return snapshots
  }
}

/**
 * No provider process survives a daemon restart. Close the work it left open:
 * runs and turns become interrupted, questions are cancelled, and an input is
 * failed only when the journal proves its provider never received it.
 */
export async function recoverInterruptedSessions(journal: AgentJournal): Promise<void> {
  const failures = new Map<string, unknown>()
  for (const page of sessionIdPages(await journal.recoveryIds())) {
    for (const snapshot of await readRecoveryPage(journal, page, failures)) {
      const { session } = snapshot
      const runs = snapshot.runs.filter(run => ["starting", "running", "stopping"].includes(run.state))
        .map(run => ({ ...run, state: "interrupted" as const, endedAt: timestamp() }))
      const turns = snapshot.turns.filter(liveTurn)
        .map(turn => ({ ...turn, state: "interrupted" as const, endedAt: timestamp() }))
      const inputs = snapshot.inputs.filter(input => input.state === "dispatching").map(input => {
        const unsent = snapshot.turns.some(turn => turn.id === input.turnId && !turn.consumed)
        return { ...input, state: unsent ? "failed" as const : "uncertain" as const,
          error: unsent ? "Daemon restarted before provider dispatch" : "Daemon restarted before delivery was confirmed" }
      })
      const permissions = snapshot.permissions.filter(permission => permission.state === "pending")
        .map(permission => ({ ...permission, state: "cancelled" as const, resolvedAt: timestamp() }))
      const elicitations = snapshot.elicitations.filter(row => row.state === "pending")
        .map(({ completedAt: _completedAt, ...row }) => ({ ...row, state: "cancelled" as const, response: { action: "cancel" as const }, resolvedAt: timestamp() }))
      const recovered = session.lifecycle === "provisioning"
        ? { ...session, lifecycle: "provision_failed" as const, error: "Session creation was interrupted", updatedAt: timestamp() } : undefined
      const events = [
        ...runs.map(row => journal.event(session.id, "run", row)),
        ...turns.map(row => journal.event(session.id, "turn", row)),
        ...inputs.map(row => journal.event(session.id, "input", row)),
        ...permissions.map(row => journal.event(session.id, "permission", row)),
        ...elicitations.map(row => journal.event(session.id, "elicitation", row)),
        ...(recovered ? [journal.event(session.id, "session", recovered)] : []),
      ]
      if (events.length) await journal.serial(session.id, () =>
        journal.commit(snapshot, { session: recovered, runs, turns, inputs, permissions, elicitations, events }))
    }
  }
  if (failures.size) {
    throw new AggregateError(failures.values(), `Could not read Session snapshots during recovery: ${[...failures.keys()].join(", ")}`)
  }
}
