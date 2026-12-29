import SelectionArea from "@viselect/vanilla"
import { useResizeObserver } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { nodeBBox, parseSvg, rectsIntersect } from "svg-core"
import { computed, nextTick, onScopeDispose, ref, shallowRef, toValue, watch, type MaybeRefOrGetter, type ShallowRef } from "vue"
import { getActiveCommentsSdk, getActivePreviewSdk } from "../core/container.ts"
import { countLines, type CommentAnchor, type CommentPreviewImage, type ComposerAttachment, type LineCommentSelection, type RegionBounds } from "../services/composer-attachments.ts"
import type { PreviewCommentTarget } from "../services/preview.ts"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import { useOptionalMachineClient } from "./usePlatformClient.ts"
import type { useLayoutStore } from "../stores/layout.ts"

type PastedCommentAttachment = Extract<ComposerAttachment, { kind: "pasted_text" }>
export interface RegionCommentItem { id: string; region: RegionBounds; label: string }
export interface CommentLocateRequest { seq: number; id: string; sessionId: string; comment: CommentAnchor }

function useCommentSessionStore() {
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

function focusComposerInput(): void {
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
  requestCommentLocate(sessionId, item.id, item.comment, layout)
  return true
}

export function requestCommentLocate(sessionId: string | undefined, id: string, comment: CommentAnchor, layout?: ReturnType<typeof useLayoutStore>): CommentLocateRequest {
  const { origin } = comment
  if (origin?.kind === "preview") {
    const { window } = origin
    const sdk = getActivePreviewSdk()
    const target = sessionId ? { sessionId } : undefined
    if (window.kind === "preview") sdk?.openPreview(window.item, { reuseExisting: true, target })
    else sdk?.openResource(window.item, { reuseExisting: true, target })
  } else if (origin?.kind === "git-diff") layout?.requestDetailsOpen()
  else if (origin?.kind === "plugin") {
    getActiveCommentsSdk()?.resolveOrigin(origin.originId)?.locate?.({ sessionId, attachmentId: id, comment, params: origin.params ?? {} })
  }
  const request = { seq: ++locateSeq, id, sessionId: sessionId ?? "", comment }
  pendingCommentLocate.value = request
  return request
}

export function normalizeLineSelection(lineCount: number, anchorIndex: number, focusIndex: number, isCommentable: (index: number) => boolean = () => true): LineCommentSelection | null {
  if (anchorIndex < 0 || anchorIndex >= lineCount || !isCommentable(anchorIndex)) return null
  let startIndex = Math.max(0, Math.min(anchorIndex, focusIndex))
  let endIndex = Math.min(lineCount - 1, Math.max(anchorIndex, focusIndex))
  while (startIndex < anchorIndex && !isCommentable(startIndex)) startIndex++
  while (endIndex > anchorIndex && !isCommentable(endIndex)) endIndex--
  return startIndex <= endIndex ? { startIndex, endIndex } : null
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
