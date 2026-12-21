import type { FollowUpRunRecord, SuperTicket } from "@deskfleet/protocol/super-agent"

export type ArchivedWorkspaceItem =
  | { kind: "ticket"; id: string; ticket: SuperTicket }
  | { kind: "run"; id: string; run: FollowUpRunRecord }

export interface ArchivedItemSortKey {
  /** Primary sort instant in epoch ms (`archivedAt`, or compatibility fallback when absent). */
  primaryMs: number
  /** Whether `primaryMs` came from an explicit `archivedAt` timestamp. */
  hasExplicitArchivedAt: boolean
  /** Secondary timestamp in epoch ms used to break ties deterministically. */
  secondaryMs: number
}

function parseTimestampMs(iso?: string): number {
  if (!iso) return Number.NEGATIVE_INFINITY
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}

/**
 * Resolve the effective sort key for an archived ticket or follow-up run record.
 *
 * Ordering (descending, newest first):
 * 1. Explicit `archivedAt` when present and valid.
 * 2. Fallback to `updatedAt` when `archivedAt` is absent or invalid.
 * 3. Entries with no valid timestamp sort after timestamped entries, preserving relative order.
 */
export function archivedItemSortKey(item: ArchivedWorkspaceItem): ArchivedItemSortKey {
  const record = item.kind === "ticket" ? item.ticket : item.run
  const explicitMs = parseTimestampMs(record.archivedAt)
  const fallbackMs = parseTimestampMs(record.updatedAt)
  if (explicitMs !== Number.NEGATIVE_INFINITY) {
    return { primaryMs: explicitMs, hasExplicitArchivedAt: true, secondaryMs: fallbackMs }
  }
  return { primaryMs: fallbackMs, hasExplicitArchivedAt: false, secondaryMs: fallbackMs }
}

export function sortArchivedWorkspaceItems(
  tickets: readonly SuperTicket[],
  runs: readonly FollowUpRunRecord[],
): ArchivedWorkspaceItem[] {
  const items: { entry: ArchivedWorkspaceItem; key: ArchivedItemSortKey; index: number }[] = []
  for (const ticket of tickets) {
    const entry: ArchivedWorkspaceItem = { kind: "ticket", id: ticket.id, ticket }
    items.push({ entry, key: archivedItemSortKey(entry), index: items.length })
  }
  for (const run of runs) {
    const entry: ArchivedWorkspaceItem = { kind: "run", id: run.id, run }
    items.push({ entry, key: archivedItemSortKey(entry), index: items.length })
  }
  items.sort((a, b) => {
    if (a.key.primaryMs !== b.key.primaryMs) return b.key.primaryMs - a.key.primaryMs
    if (a.key.hasExplicitArchivedAt !== b.key.hasExplicitArchivedAt) {
      return a.key.hasExplicitArchivedAt ? -1 : 1
    }
    if (a.key.secondaryMs !== b.key.secondaryMs) return b.key.secondaryMs - a.key.secondaryMs
    return a.index - b.index
  })
  return items.map(item => item.entry)
}
