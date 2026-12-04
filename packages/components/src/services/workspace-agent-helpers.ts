import { isValidAccentSlot, type FollowUpRunRecord, type SuperFeedbackItem, type SuperMessage, type SuperTicket } from "@deskfleet/protocol/super-agent"

export interface FollowUpMessageRunInfo {
  title: string
  sourceKind: "schedule" | "session"
  sourceTitle?: string
  scheduleId?: string
  runId?: string
  status?: FollowUpRunRecord["status"]
  provider?: string
  detail?: string
  error?: string
  timestamp?: string
  sessionId?: string
  evidenceAvailability: FollowUpRunRecord["evidenceAvailability"]
}

export const accentSlotOfTicket = (ticket?: SuperTicket) =>
  ticket && isValidAccentSlot(ticket.accentSlot) ? ticket.accentSlot : undefined

export const singleAccentSlotFor = (list: readonly SuperTicket[]) =>
  list.length === 1 ? accentSlotOfTicket(list[0]) : undefined

export function attributedTicketsForFeedbackItem(
  item: SuperFeedbackItem,
  linkedTickets: readonly SuperTicket[],
  tickets: ReadonlyMap<string, SuperTicket>,
): SuperTicket[] {
  if (item.ticketId) {
    const owned = tickets.get(item.ticketId)
    return owned ? [owned] : []
  }
  return [...linkedTickets]
}

export function visibleSessionsFor(sessions: { id: string; title?: string }[], runInfo?: FollowUpMessageRunInfo) {
  if (!runInfo) return sessions
  const filtered = runInfo.evidenceAvailability === "deleted" && runInfo.sessionId
    ? sessions.filter(item => item.id !== runInfo.sessionId)
    : [...sessions]
  if (runInfo.sessionId && runInfo.evidenceAvailability !== "deleted" && !filtered.some(item => item.id === runInfo.sessionId)) {
    filtered.push({ id: runInfo.sessionId, title: undefined })
  }
  return filtered
}

export function correctionSourceOf(message: SuperMessage | undefined, byId: ReadonlyMap<string, SuperMessage>) {
  if (!message) return
  const source = message.role === "user" ? message : byId.get(message.sourceMessageId ?? "")
  if (source?.role === "user" && source.state !== "transferred" && source.state !== "stopped") return source
}

export const evidenceAvailabilityKey = (availability: FollowUpRunRecord["evidenceAvailability"]) =>
  availability === "archived" ? "superAgent.followUp.evidenceArchived"
    : availability === "deleted" ? "superAgent.followUp.evidenceDeleted"
      : availability === "partial" ? "superAgent.followUp.evidencePartial"
        : "superAgent.followUp.evidenceRestricted"

export function formatRunTime(iso: string | undefined, locale: string): string {
  if (!iso) return ""
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  try {
    return new Intl.DateTimeFormat(locale, { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).format(date)
  } catch {
    return iso.slice(0, 16).replace("T", " ")
  }
}
