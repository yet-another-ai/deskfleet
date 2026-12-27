import type { TranscriptEntry } from "./agent-conversation.ts"

// The initial estimate and the mounted renderer must use the same windows.
export const textPageSize = 32 * 1024
export const markdownLiveNodes = 128

// Match the transcript's 15px type, 1.65 line height and .875em paragraph gap.
// Sample long messages so estimating an unmounted turn never parses Markdown
// or walks an entire pasted log.
function textHeight(text: string, width: number, markdown: boolean): number {
  const columns = Math.max(8, Math.floor(width / 7.5))
  const sample = Math.min(text.length, 8192)
  let lines = 0, gaps = 0, column = 0
  for (let i = 0; i < sample; i++) {
    const code = text.charCodeAt(i)
    if (code === 13) continue
    if (code === 10) {
      if (column || !markdown) lines += Math.max(1, Math.ceil(column / columns))
      else if (lines) gaps++
      column = 0
    } else {
      // A full-width character generally occupies two Latin columns.
      column += code >= 0x2e80 ? 2 : 1
    }
  }
  // Plain prompts and single-paragraph logs initially show one AgentTextWindow.
  const length = markdown && lines ? text.length : Math.min(text.length, textPageSize)
  const scale = length / Math.max(1, sample)
  lines += Math.ceil(column / columns)
  // Markstream's hidden blocks reserve line height. Only its mounted
  // paragraph window contributes the CSS margins.
  return 15 * (1.65 * lines * scale + 0.875 * Math.min(markdownLiveNodes, gaps * scale))
}

/** Estimate only until the keyed row has a measured height. A completed
 * response normally shows its final answer with the preceding work folded. */
export function estimateConversationRowHeight(entry: TranscriptEntry | undefined, width: number): number {
  if (!entry) return 384
  const input = entry.kind === "input"
  const last = input ? undefined : entry.steps.at(-1)
  const content = input ? entry.input.content : last?.kind === "message" && last.role === "assistant" ? last.content : undefined
  if (!content) return 384
  // The input bubble leaves room for the avatar and horizontal padding.
  const available = (width || 720) - (input ? 124 : 0)
  let body = 0
  for (const block of content) {
    if (block.type === "text") body += textHeight(block.text, available, !input)
    else body += 80
  }
  // Header, actions and spacing around the message.
  return Math.round(68 + body)
}
