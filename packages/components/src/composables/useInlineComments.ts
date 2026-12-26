import SelectionArea from "@viselect/vanilla"
import { useEventListener, useResizeObserver } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { nodeBBox, parseSvg, rectsIntersect } from "svg-core"
import { computed, nextTick, onScopeDispose, ref, shallowRef, toValue, watch, type ComputedRef, type MaybeRefOrGetter, type ShallowRef, type WatchSource } from "vue"
import { getActiveCommentsSdk, getActivePreviewSdk } from "../core/container.ts"
import { countLines, type CommentAnchor, type CommentPreviewImage, type ComposerAttachment, type LineCommentSelection, type RegionBounds } from "../services/composer-attachments.ts"
import type { PreviewCommentTarget } from "../services/preview.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useOptionalMachineClient } from "./usePlatformClient.ts"
import type { useLayoutStore } from "../stores/layout.ts"

export type PastedCommentAttachment = Extract<ComposerAttachment, { kind: "pasted_text" }>
export interface RegionCommentItem { id: string; region: RegionBounds; label: string }
export interface CommentLocateRequest { seq: number; id: string; sessionId: string; comment: CommentAnchor }

export function useCommentSessionStore() {
  const pinia = getActivePinia()
  return pinia && useOptionalMachineClient() ? useAgentSessionsStore(pinia) : undefined
}

export const hoveredCommentId = ref<string | null>(null)
export const pulsedCommentId = ref<string | null>(null)
export const pendingCommentLocate = shallowRef<CommentLocateRequest | null>(null)
let locateSeq = 0, pulseTimer: ReturnType<typeof setTimeout> | undefined

export const isCommentActive = (id: string) => hoveredCommentId.value === id || pulsedCommentId.value === id

export function pulseComment(id: string): void {
  clearTimeout(pulseTimer)
  pulsedCommentId.value = id
  pulseTimer = setTimeout(() => { if (pulsedCommentId.value === id) pulsedCommentId.value = null }, 1600)
}

export function focusComposerInput(): void {
  void nextTick(() => { document.querySelector<HTMLTextAreaElement>("[data-composer-input], .session-composer textarea")?.focus() })
}

export function locateComposerComment(id: string): void {
  pulseComment(id)
  void nextTick(() => {
    document.querySelector<HTMLElement>(`[data-attachment-id=${JSON.stringify(id)}]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "smooth" })
    focusComposerInput()
  })
}

export function locateCommentOrigin(sessionId: string | undefined, item: ComposerAttachment, layout?: ReturnType<typeof useLayoutStore>): boolean {
  if (item.kind !== "pasted_text" || !item.comment) return false
  if (item.comment.origin?.kind === "preview") {
    const { window } = item.comment.origin
    const sdk = getActivePreviewSdk()
    const target = sessionId ? { sessionId } : undefined
    if (window.kind === "preview") sdk?.openPreview(window.item, { reuseExisting: true, target })
    else sdk?.openResource(window.item, { reuseExisting: true, target })
  }
  else if (item.comment.origin?.kind === "git-diff") layout?.requestDetailsOpen()
  else if (item.comment.origin?.kind === "plugin") {
    getActiveCommentsSdk()?.resolveOrigin(item.comment.origin.originId)?.locate?.({
      sessionId, attachmentId: item.id, comment: item.comment, params: item.comment.origin.params ?? {},
    })
  }
  pendingCommentLocate.value = { seq: ++locateSeq, id: item.id, sessionId: sessionId ?? "", comment: item.comment }
  return true
}

export function trimLineSelection(lineCount: number, start: number, end: number, isCommentable: (index: number) => boolean = () => true): LineCommentSelection | null {
  let s = Math.max(0, start), e = Math.min(lineCount - 1, end)
  while (s <= e && !isCommentable(s)) s++
  while (e >= s && !isCommentable(e)) e--
  return s <= e ? { startIndex: s, endIndex: e } : null
}

export function normalizeLineSelection(lineCount: number, anchorIndex: number, focusIndex: number, isCommentable: (index: number) => boolean = () => true): LineCommentSelection | null {
  return anchorIndex >= 0 && anchorIndex < lineCount && isCommentable(anchorIndex)
    ? trimLineSelection(lineCount, Math.min(anchorIndex, focusIndex), Math.max(anchorIndex, focusIndex), isCommentable)
    : null
}

export function selectedCommentLineIndices(current: readonly ComposerAttachment[], targetKey: string, lineCount: number): Set<number> {
  const indices = new Set<number>()
  for (const item of current) {
    if (item.kind !== "pasted_text" || item.comment?.kind !== "lines" || item.comment.targetKey !== targetKey) continue
    for (let i = Math.max(0, item.comment.startIndex); i <= Math.min(lineCount - 1, item.comment.endIndex); i++) indices.add(i)
  }
  return indices
}

export function syncLineCommentAttachments(params: {
  current: readonly ComposerAttachment[]
  targetKey: string
  lineCount: number
  indices: Iterable<number>
  isCommentable?: (index: number) => boolean
  buildAttachment: (selection: LineCommentSelection, id?: string) => PastedCommentAttachment
}): ComposerAttachment[] {
  const isCommentable = params.isCommentable ?? (() => true)
  const sorted = [...new Set(params.indices)].filter(i => i >= 0 && i < params.lineCount).sort((a, b) => a - b)
  const ranges: LineCommentSelection[] = []
  for (let i = 0; i < sorted.length;) {
    const start = sorted[i]!
    let end = start
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!
    i++
    const trimmed = trimLineSelection(params.lineCount, start, end, isCommentable)
    if (trimmed) ranges.push(trimmed)
  }
  const existingIds: string[] = [], attachments: ComposerAttachment[] = []
  let insertAt = -1
  for (const item of params.current) {
    if (item.kind === "pasted_text" && item.comment?.kind === "lines" && item.comment.targetKey === params.targetKey) {
      if (insertAt === -1) insertAt = attachments.length
      existingIds.push(item.id)
    } else attachments.push(item)
  }
  if (ranges.length) attachments.splice(insertAt === -1 ? attachments.length : insertAt, 0, ...ranges.map((r, i) => params.buildAttachment(r, existingIds[i])))
  return attachments
}

export function selectedCommentBlockIndices(current: readonly ComposerAttachment[], targetKey: string, blockCount: number): Set<number> {
  const indices = new Set<number>()
  for (const item of current) {
    if (item.kind !== "pasted_text" || item.comment?.kind !== "blocks" || item.comment.targetKey !== targetKey) continue
    for (let i = Math.max(0, item.comment.startIndex); i <= Math.min(blockCount - 1, item.comment.endIndex); i++) indices.add(i)
  }
  return indices
}

/** Builds the composer attachment for a selected block range, quoting the source slice. */
export function markdownBlockCommentAttachment(params: {
  target: PreviewCommentTarget
  source: string
  blocks: readonly { startLine: number; endLine: number }[]
  selection: LineCommentSelection
  id?: string
}): PastedCommentAttachment {
  const { target, selection } = params
  const first = params.blocks[selection.startIndex]
  const last = params.blocks[selection.endIndex]
  const startLine = first?.startLine ?? 1
  const endLine = last?.endLine ?? startLine
  const range = startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
  const label = `${target.displayTitle} · ${range}`
  const body = params.source.split(/\r\n|\r|\n/u).slice(startLine - 1, endLine).join("\n")
  const text = [`@@ ${target.filePath ?? target.displayTitle} (${range}) @@`, body].join("\n")
  return {
    id: params.id ?? crypto.randomUUID(),
    kind: "pasted_text",
    label,
    uri: `deskfleet://comment/blocks/${encodeURIComponent(label)}`,
    text,
    lines: countLines(text),
    comment: {
      kind: "blocks",
      targetKey: target.targetKey,
      startIndex: selection.startIndex,
      endIndex: selection.endIndex,
      startLine,
      endLine,
      ...(target.window ? { origin: { kind: "preview", window: target.window } } : {}),
    },
  }
}

/** Groups selected block indices into contiguous ranges and rebuilds their attachments. */
export function syncBlockCommentAttachments(params: {
  current: readonly ComposerAttachment[]
  targetKey: string
  blockCount: number
  indices: Iterable<number>
  buildAttachment: (selection: LineCommentSelection, id?: string) => PastedCommentAttachment
}): ComposerAttachment[] {
  const sorted = [...new Set(params.indices)].filter(i => i >= 0 && i < params.blockCount).sort((a, b) => a - b)
  const ranges: LineCommentSelection[] = []
  for (let i = 0; i < sorted.length;) {
    const start = sorted[i]!
    let end = start
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!
    i++
    ranges.push({ startIndex: start, endIndex: end })
  }
  const existingIds: string[] = [], attachments: ComposerAttachment[] = []
  let insertAt = -1
  for (const item of params.current) {
    if (item.kind === "pasted_text" && item.comment?.kind === "blocks" && item.comment.targetKey === params.targetKey) {
      if (insertAt === -1) insertAt = attachments.length
      existingIds.push(item.id)
    } else attachments.push(item)
  }
  if (ranges.length) attachments.splice(insertAt === -1 ? attachments.length : insertAt, 0, ...ranges.map((r, i) => params.buildAttachment(r, existingIds[i])))
  return attachments
}

/** Block-level selection for rendered documents; mirrors `useLineCommentSelection`. */
export function useBlockCommentSelection(options: {
  enabled: MaybeRefOrGetter<boolean>
  blockCount: MaybeRefOrGetter<number>
  committedIndices: ComputedRef<Set<number>>
  commitIndices: (next: Set<number>) => void
  attachments?: () => readonly ComposerAttachment[]
  targetKey?: () => string | undefined
  resetSource?: WatchSource<unknown>
}) {
  const drag = ref<{ anchor: number; focus: number } | null>(null)
  const lastAnchor = ref<number | null>(null)
  const clamp = (i: number) => Math.max(0, Math.min(toValue(options.blockCount) - 1, i))
  const dragSelection = computed<LineCommentSelection | null>(() => {
    const count = toValue(options.blockCount)
    if (!drag.value || count <= 0) return null
    return { startIndex: Math.min(drag.value.anchor, drag.value.focus), endIndex: Math.max(drag.value.anchor, drag.value.focus) }
  })
  const isBlockSelected = (i: number) => options.committedIndices.value.has(i) || Boolean(dragSelection.value && i >= dragSelection.value.startIndex && i <= dragSelection.value.endIndex)
  const isBlockActive = (i: number) => {
    const activeId = hoveredCommentId.value ?? pulsedCommentId.value, key = options.targetKey?.()
    return Boolean(activeId && key && options.attachments?.().some(a => a.id === activeId && a.kind === "pasted_text" && a.comment?.kind === "blocks" && a.comment.targetKey === key && i >= a.comment.startIndex && i <= a.comment.endIndex))
  }

  function addRange(start: number, end: number): void {
    const count = toValue(options.blockCount)
    if (count <= 0) return
    const next = new Set(options.committedIndices.value)
    for (let i = Math.max(0, Math.min(start, end)); i <= Math.min(count - 1, Math.max(start, end)); i++) next.add(i)
    options.commitIndices(next)
  }
  function onBlockPointerDown(index: number, event: PointerEvent): void {
    if (event.button !== 0 || event.shiftKey || !toValue(options.enabled)) return
    event.preventDefault()
    drag.value = { anchor: clamp(index), focus: clamp(index) }
  }
  function onBlockPointerEnter(index: number): void {
    if (drag.value) drag.value.focus = clamp(index)
  }
  useEventListener("pointerup", () => {
    const current = drag.value
    drag.value = null
    if (current && current.anchor !== current.focus) { lastAnchor.value = current.focus; addRange(current.anchor, current.focus) }
  })
  useEventListener("pointercancel", () => { drag.value = null })

  function onBlockClick(index: number, event: MouseEvent): void {
    if (!toValue(options.enabled)) return
    const target = clamp(index)
    if (event.shiftKey && lastAnchor.value !== null) return addRange(lastAnchor.value, target)
    const next = new Set(options.committedIndices.value)
    lastAnchor.value = next.delete(target) ? null : (next.add(target), target)
    options.commitIndices(next)
  }

  watch(options.committedIndices, indices => { if (lastAnchor.value !== null && !indices.has(lastAnchor.value)) lastAnchor.value = null })
  if (options.resetSource) watch(options.resetSource, () => { drag.value = null; lastAnchor.value = null })
  return { isBlockSelected, isBlockActive, onBlockPointerDown, onBlockPointerEnter, onBlockClick, dragSelection }
}

export function useLineCommentSelection(options: {
  enabled: MaybeRefOrGetter<boolean>
  lineCount: MaybeRefOrGetter<number>
  committedIndices: ComputedRef<Set<number>>
  isCommentable?: (index: number) => boolean
  commitIndices: (next: Set<number>) => void
  resetSource?: WatchSource<unknown>
  attachments?: () => readonly ComposerAttachment[]
  targetKey?: () => string | undefined
  root?: Readonly<ShallowRef<HTMLElement | null>>
  findLine?: (root: HTMLElement, index: number) => HTMLElement | null | undefined
}) {
  const isCommentable = options.isCommentable ?? (() => true)
  const drag = ref<{ anchor: number; focus: number } | null>(null)
  const lastAnchor = ref<number | null>(null)
  const dragSelection = computed(() => (drag.value ? normalizeLineSelection(toValue(options.lineCount), drag.value.anchor, drag.value.focus, isCommentable) : null))
  const isLineSelected = (i: number) => isCommentable(i) && (options.committedIndices.value.has(i) || Boolean(dragSelection.value && i >= dragSelection.value.startIndex && i <= dragSelection.value.endIndex))
  const isLineActive = (i: number) => {
    const activeId = hoveredCommentId.value ?? pulsedCommentId.value, key = options.targetKey?.()
    return Boolean(activeId && key && options.attachments?.().some(a => a.id === activeId && a.kind === "pasted_text" && a.comment?.kind === "lines" && a.comment.targetKey === key && i >= a.comment.startIndex && i <= a.comment.endIndex))
  }

  function addRange(start: number, end: number): void {
    const range = normalizeLineSelection(toValue(options.lineCount), start, end, isCommentable)
    if (!range) return
    const next = new Set(options.committedIndices.value)
    for (let i = range.startIndex; i <= range.endIndex; i++) next.add(i)
    options.commitIndices(next)
  }
  function onLinePointerDown(index: number, event: PointerEvent): void {
    if (event.button !== 0 || event.shiftKey || !toValue(options.enabled)) return
    event.preventDefault()
    drag.value = { anchor: index, focus: index }
  }
  function onLinePointerEnter(index: number): void {
    if (drag.value && isCommentable(index)) drag.value.focus = index
  }
  useEventListener("pointerup", () => {
    const cur = drag.value
    drag.value = null
    if (cur && cur.anchor !== cur.focus) { lastAnchor.value = cur.focus; addRange(cur.anchor, cur.focus) }
  })
  useEventListener("pointercancel", () => { drag.value = null })

  function onLineClick(index: number, event: MouseEvent): void {
    if (!toValue(options.enabled) || !isCommentable(index)) return
    if (event.shiftKey && lastAnchor.value !== null) return addRange(lastAnchor.value, index)
    const next = new Set(options.committedIndices.value)
    lastAnchor.value = next.delete(index) ? null : (next.add(index), index)
    options.commitIndices(next)
  }

  watch(options.committedIndices, indices => { if (lastAnchor.value !== null && !indices.has(lastAnchor.value)) lastAnchor.value = null })
  if (options.resetSource) watch(options.resetSource, () => { drag.value = null; lastAnchor.value = null })
  if (options.root && options.targetKey && options.findLine) {
    watch([pendingCommentLocate, options.root, () => toValue(options.lineCount), options.targetKey], ([req, el, count, key]) => {
      if (!req || !el || !count || req.comment.kind !== "lines" || req.comment.targetKey !== key) return
      options.findLine!(el, req.comment.startIndex)?.scrollIntoView?.({ block: "center", behavior: "smooth" })
      pulseComment(req.id)
      if (pendingCommentLocate.value?.seq === req.seq) pendingCommentLocate.value = null
    }, { immediate: true, flush: "post" })
  }
  return { isLineSelected, isLineActive, onLinePointerDown, onLinePointerEnter, onLineClick }
}

const SVG_ATTRS = ["class", "x", "y", "width", "height", "cx", "cy", "r", "rx", "ry", "x1", "y1", "x2", "y2", "d", "points", "href", "fill", "stroke"] as const

function extractSvgElements(svgXml: string, region: RegionBounds): string[] {
  try {
    const doc = parseSvg(svgXml), vb = doc.viewBox ?? doc.contentBounds
    if (!vb.width || !vb.height) return []
    const box = { x: vb.x + region.x * vb.width, y: vb.y + region.y * vb.height, width: region.width * vb.width, height: region.height * vb.height }
    const sub = region.width * region.height < 0.8, hits: string[] = []
    for (const node of doc.querySelectorAll("rect, circle, ellipse, line, polyline, polygon, path, text, image")) {
      const b = nodeBBox(node, "world")
      if (!b || !rectsIntersect(box, b) || (sub && node.tag === "rect" && b.width >= vb.width * 0.95 && b.height >= vb.height * 0.95)) continue
      const id = node.id ?? node.parent?.id
      const attrs = SVG_ATTRS.flatMap(k => { const v = node.attrs[k]; return v && v !== "none" ? [`${k}="${v.length > 28 ? `${v.slice(0, 25)}...` : v}"`] : [] }).slice(0, 5).join(" ")
      const label = (node.kind === "text" ? node.runs.map(r => r.text).join(" ") : node.title ?? "").trim()
      const s = `<${node.tag}${id ? `#${id}` : ""}${attrs ? ` ${attrs}` : ""}>${label ? ` "${label.slice(0, 40)}"` : ""}`
      if (!hits.includes(s) && hits.push(s) >= 10) break
    }
    return hits
  } catch { return [] }
}

function cropImagePng(img: HTMLImageElement, region: RegionBounds): CommentPreviewImage | undefined {
  const sw = img.naturalWidth || img.clientWidth, sh = img.naturalHeight || img.clientHeight
  if (!sw || !sh) return undefined
  const sx = Math.round(region.x * sw), sy = Math.round(region.y * sh)
  const cw = Math.max(1, Math.min(sw - sx, Math.round(region.width * sw))), ch = Math.max(1, Math.min(sh - sy, Math.round(region.height * sh))), s = Math.min(1, 1024 / Math.max(cw, ch))
  try {
    const c = document.createElement("canvas")
    c.width = Math.max(1, Math.round(cw * s)); c.height = Math.max(1, Math.round(ch * s))
    c.getContext("2d")?.drawImage(img, sx, sy, cw, ch, 0, 0, c.width, c.height)
    const url = c.toDataURL("image/png")
    return url.startsWith("data:image/png;base64,") && url.length > 22 ? { mimeType: "image/png", data: url.slice(22) } : undefined
  } catch { return undefined }
}

function cropSvgPng(svg: SVGSVGElement, region: RegionBounds): Promise<CommentPreviewImage | undefined> {
  const r = svg.getBoundingClientRect()
  if (!r.width || !r.height) return Promise.resolve(undefined)
  const clone = svg.cloneNode(true) as SVGSVGElement, s = Math.min(2, 2048 / Math.max(r.width, r.height))
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg")
  clone.setAttribute("width", String(Math.round(r.width * s)))
  clone.setAttribute("height", String(Math.round(r.height * s)))
  return new Promise(res => {
    const img = new Image()
    img.onload = () => res(cropImagePng(img, region))
    img.onerror = () => res(undefined)
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`
  })
}

export function useRegionComments(options: {
  canvas: Readonly<ShallowRef<HTMLElement | null>>
  stage: Readonly<ShallowRef<HTMLElement | null>>
  media: () => HTMLImageElement | SVGSVGElement | null | undefined
  scale: () => number
  target: () => PreviewCommentTarget | undefined
  enabled?: MaybeRefOrGetter<boolean>
  kindLabel: () => string
  previewId?: string
  svgSource?: () => string | undefined
  selectables?: string
  extractElements?: (context: {
    selected: readonly Element[]
    region: RegionBounds
    media: HTMLImageElement | SVGSVGElement
  }) => readonly string[]
  disabled?: () => boolean
  onStartDrag?: () => void
  focusView?: (panX: number, panY: number, scale: number) => void
}) {
  const agents = useCommentSessionStore()
  const mediaBox = shallowRef<{ left: number; top: number; width: number; height: number } | null>(null)
  const canComment = computed(() => Boolean(options.target() && agents && (options.enabled === undefined || toValue(options.enabled)) && !options.disabled?.()))
  const regions = computed<RegionCommentItem[]>(() => {
    const t = options.target()
    return !t || !agents ? [] : (agents.draftAttachments[t.sessionId] ?? []).flatMap(item =>
      item.kind === "pasted_text" && item.comment?.kind === "region" && item.comment.targetKey === t.targetKey ? [{ id: item.id, region: item.comment, label: item.label ?? "" }] : [])
  })

  function updateMediaBox(): void {
    const el = options.media(), stageEl = options.stage.value, s = options.scale() || 1
    if (!el || !stageEl) { mediaBox.value = null; return }
    const r = el.getBoundingClientRect(), sr = stageEl.getBoundingClientRect()
    mediaBox.value = r.width > 0 && r.height > 0 ? { left: (r.left - sr.left) / s, top: (r.top - sr.top) / s, width: r.width / s, height: r.height / s } : null
  }
  useResizeObserver(options.stage, updateMediaBox)

  let instance: SelectionArea | undefined
  const destroy = () => { instance?.destroy(); instance = undefined }

  watch([options.canvas, canComment], ([canvasEl, active]) => {
    destroy()
    if (!canvasEl || !active) return
    const area = new SelectionArea({
      selectionAreaClass: "ui-comment-selection-area", startAreas: [canvasEl], boundaries: [canvasEl],
      selectables: options.selectables ? [options.selectables] : [],
      behaviour: { overlap: "drop", intersect: "touch", startThreshold: { x: 5, y: 5 }, scrolling: { manualSpeed: 0, startScrollMargins: { x: 0, y: 0 } } },
      features: { touch: true, range: false, deselectOnBlur: true, singleTap: { allow: false, intersect: "native" } },
    })
    area.on("beforestart", ({ event }) => canComment.value && !(event?.target instanceof Element && event.target.closest("button, [data-color-picker-loupe]")))
    area.on("beforedrag", () => { if (!canComment.value) return false; options.onStartDrag?.() })
    area.on("stop", ({ store }) => {
      const target = options.target(), el = options.media(), picked = [...store.selected], loc = area.getAreaLocation()
      area.clearSelection(true, true)
      if (!target || !agents || !el) return
      updateMediaBox()
      const r = el.getBoundingClientRect(), left = Math.max(r.left, Math.min(loc.x1, loc.x2)), top = Math.max(r.top, Math.min(loc.y1, loc.y2))
      const right = Math.min(r.right, Math.max(loc.x1, loc.x2)), bottom = Math.min(r.bottom, Math.max(loc.y1, loc.y2))
      if (r.width <= 0 || r.height <= 0 || right - left < 6 || bottom - top < 6) return
      const region = { x: (left - r.left) / r.width, y: (top - r.top) / r.height, width: (right - left) / r.width, height: (bottom - top) / r.height }
      const pct = (n: number) => `${Math.round(n * 100)}%`, label = `${target.displayTitle} · ${pct(region.x)}, ${pct(region.y)} (${pct(region.width)}×${pct(region.height)})`
      const svgXml = options.svgSource?.()
      const elements = options.extractElements
        ? [...options.extractElements({ selected: picked, region, media: el })]
        : svgXml
          ? extractSvgElements(svgXml, region)
          : []
      const text = [`@@ ${target.filePath ?? target.displayTitle} (${options.kindLabel()} region: x=${pct(region.x)}, y=${pct(region.y)}, w=${pct(region.width)}, h=${pct(region.height)}) @@`, ...(elements.length ? ["Matched elements:", ...elements.map(e => `- ${e}`)] : [])].join("\n")
      const isImg = el instanceof HTMLImageElement, previewImage = isImg ? cropImagePng(el, region) : undefined
      const attachment: PastedCommentAttachment = {
        id: crypto.randomUUID(), kind: "pasted_text", label, uri: `deskfleet://comment/region/${encodeURIComponent(label)}`, text, lines: countLines(text),
        comment: {
          kind: "region",
          targetKey: target.targetKey,
          previewId: options.previewId,
          origin: target.window ? { kind: "preview", window: target.window } : undefined,
          ...region,
        },
        previewImage,
      }
      agents.draftAttachments[target.sessionId] = [...(agents.draftAttachments[target.sessionId] ?? []), attachment]
      focusComposerInput()
      if (!isImg) void cropSvgPng(el, region).then(img => { if (img) agents.draftAttachments[target.sessionId] = (agents.draftAttachments[target.sessionId] ?? []).map(a => (a.id === attachment.id && a.kind === "pasted_text" ? { ...a, previewImage: img } : a)) })
    })
    instance = area
  }, { immediate: true })

  watch([pendingCommentLocate, mediaBox, options.canvas, options.stage, () => options.target()?.targetKey], ([req]) => {
    if (!req || req.comment.kind !== "region" || req.comment.targetKey !== options.target()?.targetKey) return
    if (!mediaBox.value) updateMediaBox()
    const mb = mediaBox.value, canvasEl = options.canvas.value, stageEl = options.stage.value, curScale = options.scale() || 1
    if (!mb || !canvasEl || !stageEl) return
    const cr = canvasEl.getBoundingClientRect(), sr = stageEl.getBoundingClientRect()
    const cw = canvasEl.clientWidth || cr.width, ch = canvasEl.clientHeight || cr.height, sw = stageEl.clientWidth || sr.width / curScale, sh = stageEl.clientHeight || sr.height / curScale
    if (!cw || !ch || !sw || !sh) return
    const nextScale = Math.min(4, Math.max(0.25, Math.min((cw * 0.45) / Math.max(1, req.comment.width * mb.width), (ch * 0.45) / Math.max(1, req.comment.height * mb.height))))
    const cx = mb.left + (req.comment.x + req.comment.width / 2) * mb.width, cy = mb.top + (req.comment.y + req.comment.height / 2) * mb.height
    options.focusView?.((sw / 2 - cx) * nextScale, (sh / 2 - cy) * nextScale, nextScale)
    pulseComment(req.id)
    if (pendingCommentLocate.value?.seq === req.seq) pendingCommentLocate.value = null
  }, { immediate: true, flush: "post" })

  const removeRegion = (id: string) => { const t = options.target(); if (t && agents) agents.draftAttachments[t.sessionId] = (agents.draftAttachments[t.sessionId] ?? []).filter(i => i.id !== id) }
  onScopeDispose(destroy)
  return { canComment, regions, mediaBox, updateMediaBox, removeRegion, cancelSelection: () => instance?.cancel() }
}
