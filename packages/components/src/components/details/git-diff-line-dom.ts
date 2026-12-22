import type { DiffFile } from "@git-diff-view/vue"
import type { GitDiffLine } from "./git-diff-lines.ts"

const CELL_SELECTOR = "td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num"
const LINE_SELECTOR = "[data-diff-line-select]"

interface GitDiffLineDomOptions {
  root: () => HTMLElement | null
  diffFile: () => DiffFile | null | undefined
  lines: () => readonly GitDiffLine[]
  lineIndexes: () => { old: Map<number, number>; new: Map<number, number> }
  commentLabel: (lineNumber: number | string) => string
}

interface ResolvedCell {
  cell: HTMLElement
  row: HTMLElement
  index: number
}

function setData(element: HTMLElement, key: string, value: string | null): void {
  if (value === null) {
    if (element.dataset[key] !== undefined) delete element.dataset[key]
  } else if (element.dataset[key] !== value) {
    element.dataset[key] = value
  }
}

function setAttribute(element: HTMLElement, name: string, value: string | null): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name)
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value)
  }
}

function resetCell(cell: HTMLElement): void {
  setData(cell, "diffLineSelect", null)
  setData(cell, "lineIndex", null)
  setData(cell, "lineSelected", null)
  setData(cell, "commentActive", null)
  setAttribute(cell, "aria-label", null)
  setAttribute(cell, "aria-pressed", null)
  setAttribute(cell, "role", null)
}

function resetRow(row: HTMLElement): void {
  setData(row, "lineIndex", null)
  setData(row, "lineKind", null)
}

function resolveLineIndex(
  cell: HTMLElement,
  row: HTMLElement,
  file: DiffFile,
  oldIndex: Map<number, number>,
  newIndex: Map<number, number>,
): number | undefined {
  const rowNumber = Number(row.getAttribute("data-line"))
  if (!Number.isInteger(rowNumber) || rowNumber < 1) return undefined
  const index = rowNumber - 1
  const side = cell.getAttribute("data-side") ?? row.getAttribute("data-side")
  if (side === "old") {
    const lineNumber = file.getSplitLeftLine(index)?.lineNumber
    return lineNumber === undefined ? undefined : oldIndex.get(lineNumber)
  }
  if (side === "new") {
    const lineNumber = file.getSplitRightLine(index)?.lineNumber
    return lineNumber === undefined ? undefined : newIndex.get(lineNumber)
  }
  const line = file.getUnifiedLine(index)
  if (line?.newLineNumber !== undefined) {
    const mapped = newIndex.get(line.newLineNumber)
    if (mapped !== undefined) return mapped
  }
  return line?.oldLineNumber === undefined ? undefined : oldIndex.get(line.oldLineNumber)
}

/** Bridges the query-free diff line data to @git-diff-view/vue's rendered line cells. */
export function createGitDiffLineDom(options: GitDiffLineDomOptions) {
  let decoratedCells = new Set<HTMLElement>()
  let decoratedRows = new Set<HTMLElement>()
  const lineElements = new Map<number, HTMLElement>()

  function resolveCells(): ResolvedCell[] {
    const root = options.root()
    const file = options.diffFile()
    if (!root || !file) return []
    const indexes = options.lineIndexes()
    const resolved: ResolvedCell[] = []
    for (const cell of root.querySelectorAll<HTMLElement>(CELL_SELECTOR)) {
      const row = cell.parentElement
      if (!row) continue
      const index = resolveLineIndex(cell, row, file, indexes.old, indexes.new)
      if (index !== undefined) resolved.push({ cell, row, index })
    }
    return resolved
  }

  function indexResolvedCells(resolved: readonly ResolvedCell[]): void {
    lineElements.clear()
    for (const { cell, index } of resolved) if (!lineElements.has(index)) lineElements.set(index, cell)
  }

  function decorate(selected: ReadonlySet<number>, active: ReadonlySet<number>): void {
    const resolved = resolveCells()
    const cells = new Set<HTMLElement>()
    const rows = new Set<HTMLElement>()
    lineElements.clear()
    for (const { cell, row, index } of resolved) {
      const line = options.lines()[index]
      if (!line) continue
      const isSelected = selected.has(index)
      const lineNumber = line.after ?? line.before ?? ""
      setData(cell, "diffLineSelect", "")
      setData(cell, "lineIndex", String(index))
      setData(cell, "lineSelected", isSelected ? "true" : null)
      setData(cell, "commentActive", active.has(index) ? "true" : null)
      setAttribute(cell, "aria-label", options.commentLabel(lineNumber))
      setAttribute(cell, "aria-pressed", isSelected ? "true" : "false")
      setAttribute(cell, "role", "button")
      setData(row, "lineIndex", String(index))
      setData(row, "lineKind", line.kind)
      cells.add(cell)
      rows.add(row)
      if (!lineElements.has(index)) lineElements.set(index, cell)
    }
    for (const cell of decoratedCells) if (!cells.has(cell)) resetCell(cell)
    for (const row of decoratedRows) if (!rows.has(row)) resetRow(row)
    decoratedCells = cells
    decoratedRows = rows
  }

  function lineElement(index: number): HTMLElement | undefined {
    const cached = lineElements.get(index)
    if (cached?.isConnected) return cached
    indexResolvedCells(resolveCells())
    return lineElements.get(index)
  }

  function lineIndexAt(target: EventTarget | null): number | undefined {
    if (!(target instanceof Element)) return undefined
    const cell = target.closest<HTMLElement>(LINE_SELECTOR)
    if (!cell) return undefined
    const index = Number(cell.dataset.lineIndex)
    return Number.isInteger(index) ? index : undefined
  }

  return { decorate, lineElement, lineIndexAt }
}
