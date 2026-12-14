import { getMarkdown } from "markstream-vue"

export interface MarkdownBlockHeading { level: number; text: string }

export interface MarkdownBlockRange {
  /** Position among top-level blocks, matching the rendered node order. */
  index: number
  /** markdown-it top-level token type. */
  type: string
  /** 1-based first source line, inclusive. */
  startLine: number
  /** 1-based last source line, inclusive. */
  endLine: number
  heading?: MarkdownBlockHeading
}

interface MarkdownToken {
  type: string
  level: number
  nesting: number
  map: [number, number] | null
  content: string
  tag: string
}

interface MarkdownParser { parse(source: string, env?: unknown): MarkdownToken[] }

/**
 * Token types produced by markstream's renderer for each source block type.
 * Markdown fences can render as a plugin diagram, so type equality is not enough.
 */
const RENDERED_NODE_TYPES: Record<string, readonly string[]> = {
  heading_open: ["heading"],
  paragraph_open: ["paragraph"],
  bullet_list_open: ["list"],
  ordered_list_open: ["list"],
  blockquote_open: ["blockquote", "admonition"],
  fence: ["code_block", "mermaid", "d2", "infographic", "math_block", "vmr_container"],
  code_block: ["code_block"],
  hr: ["thematic_break", "hr"],
  html_block: ["html_block"],
  table_open: ["table"],
  math_block: ["math_block"],
}

/**
 * Reports whether a scanned source block can be the rendered node at the same
 * top-level position. Used to verify alignment before enabling block comments.
 */
export function markdownBlockMatches(sourceType: string, renderedType: string | undefined): boolean {
  return (RENDERED_NODE_TYPES[sourceType] ?? [sourceType]).includes(renderedType ?? "")
}

let parser: MarkdownParser | undefined

function markdownParser(): MarkdownParser {
  // Block structure is independent of the renderer's inline customizations.
  parser ??= getMarkdown("deskfleet-markdown-blocks") as unknown as MarkdownParser
  return parser
}

/**
 * Lists top-level source blocks with their line ranges. markdown-it token maps
 * are authoritative, so fences, setext headings, and CRLF need no heuristics.
 */
export function markdownBlockRanges(text: string): MarkdownBlockRange[] {
  let tokens: MarkdownToken[]
  try { tokens = markdownParser().parse(text, {}) }
  catch { return [] }
  const lines = markdownSourceLines(text)
  const blocks: MarkdownBlockRange[] = []
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    const map = token.map
    if (token.level !== 0 || token.nesting === -1 || token.type === "inline" || !map || map[1] <= map[0]) continue
    const startLine = map[0] + 1
    // markdown-it includes a trailing blank line in some block maps.
    let endLine = map[1]
    while (endLine > startLine && (lines[endLine - 1] ?? "").trim() === "") endLine--
    const heading = token.type === "heading_open"
      ? { level: Number(token.tag.slice(1)) || 1, text: tokens[index + 1]?.content.trim() ?? "" }
      : undefined
    blocks.push({
      index: blocks.length,
      type: token.type,
      startLine,
      endLine,
      heading,
    })
  }
  return blocks
}

/** Splits Markdown source into lines without reflowing endings. */
export function markdownSourceLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/u)
}

/** Limits block comment targets so a huge generated file cannot mount thousands of rows. */
export const MAX_MARKDOWN_COMMENT_BLOCKS = 400
