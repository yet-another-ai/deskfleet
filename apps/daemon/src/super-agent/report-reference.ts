import { superTaskText, type StoredSuperMessage, type SuperRoom } from "./state.ts"

export interface ReportReference { messageId: string; ticketId: string; label: string }
export interface ReportSelection {
  report?: ReportReference
  excerpt?: string
  choices?: ReportReference[]
  /** Original instruction when the user is choosing a previously requested clarification. */
  instruction?: string
  targetsReport?: boolean
}

const ordinals = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth"]
const numbers = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"]
const chinese = "一二三四五六七八九"

export function referencedOrdinal(text: string): number | undefined {
  return ordinals.map((ordinal, i) => {
    const value = i + 1
    return new RegExp(`\\b(?:${ordinal} (?:option|approach|proposal|recommendation)|(?:option|approach|proposal|recommendation) (?:#?${value}|${numbers[i]}))\\b|(?:第\\s*[${chinese[i]}${value}]\\s*(?:个|项|条|种)(?:方案|建议|选项)?|(?:方案|选项)\\s*[${chinese[i]}${value}])`, "iu").test(text) ? value : undefined
  }).find(Boolean)
}

function optionOffset(text: string, n: number): number {
  const explicit = new RegExp(`\\b(?:option|approach|proposal|recommendation)\\s+(?:#?${n}|${numbers[n - 1]})\\b|(?:选项|方案|建议)\\s*[${chinese[n - 1]}${n}]|第[${chinese[n - 1]}${n}](?:个|种)方案`, "iu")
  const offset = text.search(explicit)
  return offset >= 0 ? offset : text.search(new RegExp(`(?:^|\\n)\\s*(?:[*_-]\\s*)?\\**${n}[.)、：:]\\s*`, "u"))
}

function excerpt(text: string, offset: number): string {
  if (text.length <= 6000) return text
  const start = Math.max(0, offset - 240)
  return (start ? "…\n" : "") + text.slice(start, start + 6000) + (start + 6000 < text.length ? "\n…" : "")
}

export function visibleReports(room: SuperRoom, sourceMessageId: string) {
  const index = room.messages.findIndex(m => m.id === sourceMessageId)
  const archived = new Set(room.tickets.filter(t => t.archiveState).map(t => t.id))
  for (const ticket of room.tickets) if (ticket.objectiveId && archived.has(ticket.objectiveId)) archived.add(ticket.id)
  return room.messages.slice(0, index < 0 ? room.messages.length : index)
    .filter(m => m.workerEvent === "result" && m.ticketId && !archived.has(m.ticketId))
}

/** Select an authorized report from this persisted room, including results outside the recent dialogue. */
export function resolveReportReference(room: SuperRoom, message: StoredSuperMessage): ReportSelection {
  const index = room.messages.findIndex(m => m.id === message.id)
  const preceding = room.messages.slice(0, index < 0 ? undefined : index)
  const reports = visibleReports(room, message.id)
  const describe = (m: StoredSuperMessage): ReportReference => ({
    messageId: m.id, ticketId: m.ticketId!,
    label: `${room.tickets.find(t => t.id === m.ticketId)?.title ?? m.ticketId} · ${m.id.slice(-8)}`,
  })
  let instruction = superTaskText(message)
  const quoted = preceding.find(m => m.id === message.replyTo)
  let selected = reports.find(m => m.id === quoted?.id || (message.replyTo && m.logicalId === message.replyTo))
  const lastUser = preceding.findLast(m => m.role === "user")
  const lastQuestion = quoted?.reportChoices?.length ? quoted : preceding.findLast(m => lastUser && m.sourceMessageId === lastUser.id && m.reportChoices?.length)
  if (!selected && lastQuestion?.reportChoices?.length && (!quoted || lastQuestion === quoted)) {
    const choice = lastQuestion.reportChoices.find((item, i) => item.label === instruction.trim()
      || item.messageId === instruction.trim() || String(i + 1) === instruction.trim())
    if (choice) {
      selected = reports.find(m => m.id === choice.messageId)
      const original = preceding.find(m => m.id === lastQuestion.sourceMessageId)
      if (selected && original) instruction = superTaskText(original)
    }
  }
  const ordinal = referencedOrdinal(instruction)
  if (!selected && !quoted && ordinal && !room.pendingQuestion) {
    let possible = reports.filter(m => optionOffset(m.text, ordinal) >= 0)
    const named = possible.filter(m => {
      const title = room.tickets.find(t => t.id === m.ticketId)?.title.trim()
      return title && instruction.toLowerCase().includes(title.toLowerCase())
    })
    if (named.length) possible = named
    if (possible.length > 1) return { choices: possible.map(describe) }
    selected = possible[0]
  }
  if (!selected) return {}
  return { report: describe(selected), excerpt: excerpt(selected.text, ordinal ? optionOffset(selected.text, ordinal) : 0), instruction, targetsReport: !!ordinal }
}
