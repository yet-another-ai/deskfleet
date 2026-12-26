import { createHash } from "node:crypto"
import type { MemoryTurnStartedContext } from "eve/memory"

type Turn = MemoryTurnStartedContext["turn"]

export interface Note {
  key: string
  fact: string
  kind: string
  revision: number
  updatedAt: number
  sourceSessionId?: string
}

/** Read only the authenticated delivery. A turn can contain channel context,
 * memories, quoted third-party text or steering by another person. */
export function directMessage(turn: Turn, proof: unknown): string | undefined {
  if (typeof proof !== "string") return
  for (const message of turn.input) {
    if (message.role !== "user") continue
    const text = typeof message.content === "string" ? message.content
      : message.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n")
    if (createHash("sha256").update(text).digest("hex") === proof) return text
  }
}

// Capture only short, standalone preferences on a small set of known topics.
// Never preserve the raw message in a candidate. More nuanced decisions, roles
// and project lessons require an explicit save with their scope in the fact.
export function suggestion(text: string) {
  if (text.length > 120) return
  const sentence = text.trim().replace(/[.。！!]$/u, "")
  const language = /^(?:以后|今后|下次|我说过了)[，, ]*(?:请)?(?:都|一律)?用(中文|英文|日文|日语|英语)(?:回复|回答)(?:我)?$/u.exec(sentence)
    ?? /^(?:please )?(?:always |from now on,? )(?:reply|respond|answer) in (English|Chinese|Japanese|Spanish|French|German)$/iu.exec(sentence)
    ?? /^今後は(日本語|英語|中国語)で(?:返信|回答)してください$/u.exec(sentence)
  if (language) return { key: "language", fact: language[1]!, kind: "preference" }
  // Commands are never executed here. Only a complete, known verification
  // preference can be proposed. Arguments, shell operators and URLs stay out.
  const command = /^(?:please )?(?:always |from now on,? )(?:use|run) (.+?)(?: for (?:checks|verification))?$/iu.exec(sentence)
    ?? /^(?:以后|今后|我说过了)[，, ]*(?:请)?(?:都|一律)?(?:用|执行|运行) *(.+?)(?: *做检查)?$/u.exec(sentence)
  const check = command?.[1]?.replace(/^`(.+)`$/u, "$1")
  if (check && ["mise run check", "cargo test", "npm test", "pnpm test", "bun test"].includes(check)) {
    return { key: "verification-command", fact: `Preferred verification command: ${check}.`, kind: "preference" }
  }
  if (/^(?:以后|今后|下次)(?:请)?(?:回复|回答)(?:尽量)?简短(?:一点)?$/u.test(sentence)
      || /^(?:please )?always keep (?:your )?(?:answers|replies) (?:short|brief)$/iu.test(sentence)) {
    return { key: "reply-style", fact: "Prefer concise replies.", kind: "preference" }
  }
}

// The active index fits in one small response. Use only the most relevant
// notes in the prompt and keep the full list available on explicit request.
export function relevant(notes: Note[], message: string) {
  const text = message.toLowerCase().slice(0, 2048)
  const terms = new Set(text.match(/[\p{L}\p{N}]{2,}/gu) ?? [])
  for (const part of text.matchAll(/(?=([\p{Script=Han}]{2}))/gu)) terms.add(part[1]!)
  function score(note: Note) {
    const key = note.key.toLowerCase()
    const content = key + " " + note.fact.toLowerCase()
    let value = note.kind === "role" || key === "language" ? 10 : note.kind === "preference" ? 3 : 0
    if (text.includes(key)) value += 8
    for (const term of terms) if (content.includes(term)) value++
    return value
  }
  return notes.map(note => ({ note, score: score(note) }))
    .sort((a, b) => b.score - a.score || b.note.updatedAt - a.note.updatedAt)
    .slice(0, 12)
    .map(({ note: { key, fact, kind, revision } }) => ({ key, fact, kind, revision }))
}
