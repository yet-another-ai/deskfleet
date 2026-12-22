import { SplitSide, type DiffFile } from "@git-diff-view/vue"
import type { GitDiffLine } from "./git-diff-lines.ts"

export interface GitDiffLineIndexes {
  old: Map<number, number>
  new: Map<number, number>
}

export interface GitDiffLineViewOptions {
  file: DiffFile | null | undefined
  mode: "unified" | "split"
  lines: readonly GitDiffLine[]
  indexes: GitDiffLineIndexes
}

interface LineTargets {
  cells: Set<string>
  gutters: Set<string>
}

function addUnifiedTargets(target: LineTargets, row: number): void {
  const cell = `tr[data-line="${row}"] > td.diff-line-num`
  target.cells.add(cell)
  target.cells.add(`${cell} + td`)
  target.gutters.add(cell)
}

function addSplitTargets(target: LineTargets, row: number, side: SplitSide): void {
  const name = side === SplitSide.old ? "old" : "new"
  const cell = `tr[data-line="${row}"] > td.diff-line-${name}-num`
  target.cells.add(cell)
  target.cells.add(`tr[data-line="${row}"] > td.diff-line-${name}-content`)
  target.gutters.add(cell)
}

function collectTargets(index: number, options: GitDiffLineViewOptions, target: LineTargets): void {
  const { file, lines, mode } = options
  const line = lines[index]
  if (!file || !line) return
  if (mode === "split") {
    if (line.before !== undefined) {
      const row = file.getSplitLineIndexByLineNumber(line.before, SplitSide.old)
      if (row >= 0) addSplitTargets(target, row + 1, SplitSide.old)
    }
    if (line.after !== undefined) {
      const row = file.getSplitLineIndexByLineNumber(line.after, SplitSide.new)
      if (row >= 0) addSplitTargets(target, row + 1, SplitSide.new)
    }
    return
  }
  const side = line.after !== undefined ? SplitSide.new : SplitSide.old
  const lineNumber = side === SplitSide.new ? line.after : line.before
  if (lineNumber === undefined) return
  const row = file.getUnifiedLineIndexByLineNumber(lineNumber, side)
  if (row < 0) return
  addUnifiedTargets(target, row + 1)
}

/** Build scoped CSS for selected and active diff lines from reactive line state. */
export function gitDiffLineHighlightStyle(params: GitDiffLineViewOptions & {
  scope: string
  selected: ReadonlySet<number>
  active: ReadonlySet<number>
}): string {
  if (!params.file || (!params.selected.size && !params.active.size)) return ""
  const prefix = `[data-git-diff-scope="${params.scope}"]`
  const rules: string[] = []
  const states = [
    { indices: params.selected, background: "color-mix(in srgb, var(--ui-color-accent) 15%, transparent)", shadow: "inset 2px 0 0 var(--ui-color-accent)" },
    { indices: params.active, background: "color-mix(in srgb, var(--ui-color-accent) 28%, transparent)", shadow: "inset 3px 0 0 var(--ui-color-accent)" },
  ] as const
  for (const state of states) {
    if (!state.indices.size) continue
    const target: LineTargets = { cells: new Set(), gutters: new Set() }
    for (const index of state.indices) collectTargets(index, params, target)
    if (!target.cells.size) continue
    rules.push(`${[...target.cells].map(selector => `${prefix} ${selector}`).join(", ")} { background-color: ${state.background} !important; }`)
    rules.push(`${[...target.gutters].map(selector => `${prefix} ${selector}`).join(", ")} { box-shadow: ${state.shadow}; }`)
  }
  return rules.join("\n")
}

/** Resolve a gutter cell event target to the parsed diff line index using DiffFile data. */
export function gitDiffLineIndexAt(target: EventTarget | null, options: GitDiffLineViewOptions): number | undefined {
  const { file, indexes } = options
  if (!file || !(target instanceof Element)) return undefined
  const cell = target.closest<HTMLElement>("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  if (!cell) return undefined
  const row = cell.parentElement
  const rowNumber = Number(row?.getAttribute("data-line"))
  if (!Number.isInteger(rowNumber) || rowNumber < 1) return undefined
  const rowIndex = rowNumber - 1
  if (cell.classList.contains("diff-line-old-num")) {
    const lineNumber = file.getSplitLeftLine(rowIndex)?.lineNumber
    return lineNumber === undefined ? undefined : indexes.old.get(lineNumber)
  }
  if (cell.classList.contains("diff-line-new-num")) {
    const lineNumber = file.getSplitRightLine(rowIndex)?.lineNumber
    return lineNumber === undefined ? undefined : indexes.new.get(lineNumber)
  }
  const line = file.getUnifiedLine(rowIndex)
  if (line?.newLineNumber !== undefined) {
    const mapped = indexes.new.get(line.newLineNumber)
    if (mapped !== undefined) return mapped
  }
  return line?.oldLineNumber === undefined ? undefined : indexes.old.get(line.oldLineNumber)
}

/** Row selector used for event-driven locate scrolling. */
export function gitDiffLineRowSelector(index: number, options: GitDiffLineViewOptions): string | undefined {
  const { file, lines, mode } = options
  const line = lines[index]
  if (!file || !line) return undefined
  if (mode === "split") {
    if (line.after !== undefined) {
      const row = file.getSplitLineIndexByLineNumber(line.after, SplitSide.new)
      if (row >= 0) return `tr[data-line="${row + 1}"]`
    }
    if (line.before !== undefined) {
      const row = file.getSplitLineIndexByLineNumber(line.before, SplitSide.old)
      if (row >= 0) return `tr[data-line="${row + 1}"]`
    }
    return undefined
  }
  const side = line.after !== undefined ? SplitSide.new : SplitSide.old
  const lineNumber = side === SplitSide.new ? line.after : line.before
  if (lineNumber === undefined) return undefined
  const row = file.getUnifiedLineIndexByLineNumber(lineNumber, side)
  return row >= 0 ? `tr[data-line="${row + 1}"]` : undefined
}

/** Locate a rendered diff row for a line index, used only for explicit locate requests. */
export function gitDiffLineElement(root: HTMLElement, index: number, options: GitDiffLineViewOptions): HTMLElement | null {
  const selector = gitDiffLineRowSelector(index, options)
  return selector ? root.querySelector<HTMLElement>(selector) : null
}
