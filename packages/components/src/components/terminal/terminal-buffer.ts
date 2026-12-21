import type { IBufferCell, IBufferLine, Terminal } from "@xterm/xterm"
import type { CSSProperties } from "vue"
import { resolveTerminalTheme, TERMINAL_COLOR_KEYS, type TerminalColors } from "@deskfleet/client/terminal-theme"

export interface TerminalStyledRun {
  text: string
  style?: CSSProperties
}

export interface TerminalBufferSnapshot {
  text: string
  lines: string[]
  styledLines: TerminalStyledRun[][]
  anchorLine: number
  anchorRowOffset: number
  viewportY: number
  atBottom: boolean
}

const ANSI_KEYS = TERMINAL_COLOR_KEYS.slice(4)
const DEFAULT_THEME = resolveTerminalTheme("deskfleet")
const CUBE = [0, 95, 135, 175, 215, 255] as const

const hex = (n: number): string => `#${(n & 0xffffff).toString(16).padStart(6, "0")}`

function paletteColor(index: number, theme: TerminalColors): string | undefined {
  if (index < 0 || index > 255) return undefined
  if (index < 16) return theme[ANSI_KEYS[index]!]
  if (index < 232) {
    const n = index - 16
    return hex((CUBE[Math.floor(n / 36)]! << 16) | (CUBE[Math.floor((n % 36) / 6)]! << 8) | CUBE[n % 6]!)
  }
  const g = 8 + (index - 232) * 10
  return hex((g << 16) | (g << 8) | g)
}

function cellStyle(cell: IBufferCell, theme: TerminalColors, boldAsBright: boolean): { key: string; style?: CSSProperties } {
  if (cell.isAttributeDefault()) return { key: "" }

  const bold = Boolean(cell.isBold())
  let fg = cell.isFgRGB() ? hex(cell.getFgColor())
    : cell.isFgPalette() ? paletteColor(bold && boldAsBright && cell.getFgColor() < 8 ? cell.getFgColor() + 8 : cell.getFgColor(), theme)
      : undefined
  let bg = cell.isBgRGB() ? hex(cell.getBgColor())
    : cell.isBgPalette() ? paletteColor(cell.getBgColor(), theme)
      : undefined
  if (cell.isInverse()) [fg, bg] = [bg ?? theme.background, fg ?? theme.foreground]
  if (cell.isInvisible()) fg = "transparent"

  const decoration = [
    cell.isUnderline() && "underline",
    cell.isStrikethrough() && "line-through",
    cell.isOverline() && "overline",
  ].filter(Boolean).join(" ")

  const style: CSSProperties = {}
  if (fg) style.color = fg
  if (bg) style.backgroundColor = bg
  if (bold) style.fontWeight = "700"
  if (cell.isItalic()) style.fontStyle = "italic"
  if (cell.isDim()) style.opacity = 0.65
  if (decoration) style.textDecorationLine = decoration

  const key = Object.keys(style).length ? `${fg ?? ""}|${bg ?? ""}|${bold ? 1 : 0}${cell.isItalic() ? 1 : 0}${cell.isDim() ? 1 : 0}|${decoration}` : ""
  return key ? { key, style } : { key: "" }
}

type Run = TerminalStyledRun & { key: string }

function pushRun(runs: Run[], key: string, text: string, style?: CSSProperties): void {
  const last = runs[runs.length - 1]
  if (last && last.key === key) last.text += text
  else runs.push(style ? { key, text, style } : { key: "", text })
}

function appendRow(
  runs: Run[],
  line: IBufferLine,
  trimRight: boolean,
  scratch: IBufferCell | undefined,
  theme: TerminalColors,
  boldAsBright: boolean,
): void {
  if (!scratch || typeof line.getCell !== "function" || typeof line.length !== "number") {
    const text = line.translateToString(trimRight)
    if (text) pushRun(runs, "", text)
    return
  }
  let end = line.length - 1
  if (trimRight) {
    while (end >= 0) {
      const cell = line.getCell(end, scratch)
      if (!cell || cell.getWidth() === 0 || ((cell.getChars() === "" || cell.getChars() === " ") && cell.isBgDefault() && !cell.isInverse())) end--
      else break
    }
  }
  for (let col = 0; col <= end; col++) {
    const cell = line.getCell(col, scratch)
    if (!cell || cell.getWidth() === 0) continue
    const { key, style } = cellStyle(cell, theme, boldAsBright)
    pushRun(runs, key, cell.getChars() || " ", style)
  }
}

/**
 * Extract styled and plain text from the active xterm buffer, rejoining soft-wrapped
 * rows into logical lines while preserving ANSI colors and text styles.
 */
export function extractTerminalBufferText(terminal: Terminal, theme: TerminalColors = DEFAULT_THEME): TerminalBufferSnapshot {
  const buffer = terminal.buffer.active
  if (buffer.length <= 0) {
    return { text: "", lines: [], styledLines: [], anchorLine: 0, anchorRowOffset: 0, viewportY: 0, atBottom: true }
  }

  const scratch = typeof buffer.getNullCell === "function" ? buffer.getNullCell() : undefined
  const boldAsBright = terminal.options?.drawBoldTextInBrightColors !== false
  const entries: { text: string; runs: TerminalStyledRun[]; startRow: number; endRow: number }[] = []
  let current: Run[] = []
  let active = false
  let startRow = 0

  const flush = (endRow: number): void => {
    if (!active) return
    const runs = current.map(({ text, style }) => (style ? { text, style } : { text }))
    entries.push({ text: runs.map(r => r.text).join(""), runs, startRow, endRow })
    current = []
    active = false
  }

  for (let row = 0; row < buffer.length; row++) {
    const line = buffer.getLine(row)
    if (!line) continue
    const nextWrapped = row + 1 < buffer.length && Boolean(buffer.getLine(row + 1)?.isWrapped)
    if (!line.isWrapped) {
      if (active) flush(row - 1)
      startRow = row
    } else if (!active) {
      startRow = row
    }
    active = true
    appendRow(current, line, !nextWrapped, scratch, theme, boldAsBright)
  }
  flush(buffer.length - 1)

  let last = entries.length - 1
  while (last >= 0 && entries[last]!.text === "") last--
  const trimmed = last >= 0 ? entries.slice(0, last + 1) : []
  const lines = trimmed.map(e => e.text)
  const viewportY = Math.max(0, buffer.viewportY)
  const match = trimmed.findIndex(e => e.endRow >= viewportY)
  const anchorLine = trimmed.length === 0 ? 0 : match === -1 ? trimmed.length - 1 : match
  const anchorEntry = trimmed[anchorLine]

  return {
    text: lines.join("\n"),
    lines,
    styledLines: trimmed.map(e => e.runs),
    anchorLine,
    anchorRowOffset: anchorEntry ? Math.max(0, viewportY - anchorEntry.startRow) : 0,
    viewportY,
    atBottom: viewportY >= buffer.baseY,
  }
}
