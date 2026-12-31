<script setup lang="ts">
import { AppWindow, Copy, Download, ExternalLink, Eye, FileCode, FolderOpen, LocateFixed, Maximize2, MessageSquare, MessageSquarePlus, PanelRight, Pipette, RotateCcwSquare, RotateCwSquare, SquareCode } from "@lucide/vue"
import { onKeyStroke, useEventListener, useResizeObserver, watchImmediate } from "@vueuse/core"
import { getActivePinia } from "pinia"
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, provide, ref, shallowRef, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import { useFileTarget } from "../../composables/useFileTarget.ts"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { useDocumentScrollSync } from "../../composables/useDocumentScrollSync.ts"
import { useOpenInNewWindow } from "../../composables/useOpenInNewWindow.ts"
import { useOptionalMachineClient, usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useUiShell } from "../../core/container.ts"
import { router } from "../../router/index.ts"
import { agentResourceContextKey, downloadPreview, isFileResource, revealResourceLabel, type AgentResourceContext } from "../../services/agent-resources.ts"
import type { CsvManualEncoding } from "../../services/csv-preview.ts"
import { markdownBlockRanges } from "../../services/markdown-blocks.ts"
import {
  conversationEntryIdKey,
  decodeDataUrlBytes,
  decodeDataUrlText,
  decodePreviewText,
  previewDefaultTitle,
  registerPreviewActionsKey,
  resolveAvailableViews,
  resolveInitialView,
  resolvePreviewCommentKind,
  resolvePreviewContribution,
  resolvePreviewFormat,
  resolvePreviewLayout,
  type OfficePreviewKind,
  type PreviewCommentTarget,
  type PreviewDescriptor,
  type PreviewKind,
  type PreviewMode,
  type PreviewSource,
  type PreviewToolbarAction,
  type PreviewView,
  type PreviewViewLayout,
} from "../../services/preview.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { focusPreview, locatePreviewInMainView, usePreviewActions } from "../../stores/previews.ts"
import InlineCommentRail from "../common/InlineCommentRail.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { copyClipboardText, UiMenuItem, UiMenuSeparator } from "../common/ui-menu.ts"
import CodeSourcePreview from "./CodeSourcePreview.vue"
import ColorPickerLoupe from "./ColorPickerLoupe.vue"
import CsvPreview from "./CsvPreview.vue"
import HtmlPreview from "./HtmlPreview.vue"
import ImagePreview from "./ImagePreview.vue"
import MarkdownPreview from "./MarkdownPreview.vue"
import PreviewToolbar from "./PreviewToolbar.vue"

const ModelPreview = defineAsyncComponent(() => import("./ModelPreview.vue"))
const OfficePreview = defineAsyncComponent(() => import("./OfficePreview.vue"))
const URL_VIEWS = new Set<PreviewView>(["image", "audio", "video", "model", "docx", "xlsx", "pptx"])
function isOfficeView(view: PreviewView): view is OfficePreviewKind {
  return view === "docx" || view === "xlsx" || view === "pptx"
}

interface PreviewPaneHandle {
  readonly viewportElement: HTMLElement | null
  topLine(): number | undefined
  scrollToLine(line: number): void
}

const props = withDefaults(defineProps<{
  kind?: PreviewKind
  /** Resource URL or file path; omit for inline text or raw byte previews. */
  content?: string
  data?: Uint8Array
  /** Inline text payload (e.g. Mermaid source or decoded file text). */
  text?: string
  title?: string
  alt?: string
  mimeType?: string
  filename?: string
  basePath?: string
  requestedLines?: { start: number; end: number }
  mode?: PreviewMode
  source?: PreviewSource
  resourceRequest?: FileResourceRequest
  api?: FilesApi
  canOpen?: boolean
  loading?: boolean
  /** Inline callers wrapping PreviewViewer in a persistent anchor pass false to avoid duplicate [data-preview] markers. */
  locateAnchor?: boolean
}>(), {
  mode: "inline",
  loading: false,
  locateAnchor: true,
})

const { t, locale } = useI18n()
const client = usePlatformClient()
const uiShell = useUiShell()
const filesApi = computed(() => props.api ?? client.files)
const pinia = getActivePinia()
const layout = pinia ? useLayoutStore(pinia) : undefined
const machine = pinia && useOptionalMachineClient()
const { openPreviewFromAction } = usePreviewActions()
const root = useTemplateRef<HTMLElement>("root")
const surface = useTemplateRef<HTMLElement>("surface")
const mediaCanvas = useTemplateRef<HTMLElement>("mediaCanvas")
const markdownPane = useTemplateRef<PreviewPaneHandle>("markdownPane")
const sourcePane = useTemplateRef<PreviewPaneHandle>("sourcePane")
const injectedEntryId = inject(conversationEntryIdKey, computed(() => undefined))
const injectedContext = inject(agentResourceContextKey, computed(() => undefined))
const sessionId = computed(() => {
  if (props.source?.sessionId) return props.source.sessionId
  if (props.resourceRequest?.sessionId) return props.resourceRequest.sessionId
  if (injectedContext.value?.sessionId) return injectedContext.value.sessionId
  const route = router.currentRoute.value
  return route.name === "session" && typeof route.params.sessionId === "string" ? route.params.sessionId : undefined
})
const fallbackTarget = useFileTarget(computed(() => {
  if (injectedContext.value || !machine) return undefined
  const fleet = useFleetStore(pinia)
  return sessionId.value ? fleet.findSession(sessionId.value)?.machine.id : fleet.newSessionTarget?.machine.id
}))
const resourceContext = computed<AgentResourceContext | undefined>(() =>
  injectedContext.value ?? (fallbackTarget.value ? { target: fallbackTarget.value, sessionId: sessionId.value ?? "" } : undefined),
)

const isDirectUrl = computed(() => Boolean(props.content && /^(?:data:|blob:|https?:\/\/)/iu.test(props.content)))
const isLocalResource = computed(() => !props.data && props.text === undefined && Boolean(props.content) && !isDirectUrl.value && isFileResource(props.content!))
const loadedUrl = ref<string>()
const generatedBlobUrl = ref<string>()
const loadedBytes = shallowRef<Uint8Array>()
const loadedMime = ref<string>()
const loadedName = ref<string>()
const loadedCanOpen = ref<boolean>()
const loadError = ref<string>()
const actionError = ref<string>()
const registeredActions = shallowRef<PreviewToolbarAction[]>([])
const pickingColor = ref(false)
const commentMode = ref(false)
const videoRotation = ref<0 | 90 | 180 | 270>(0)
const mediaCanvasSize = ref({ width: 0, height: 0 })
const nativeFullscreen = ref(false)
const fallbackFullscreen = ref(false)
const isFullscreen = computed(() => nativeFullscreen.value || fallbackFullscreen.value)
const iframeMasked = ref(false)

function isSplitterTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".dv-sash, .ui-sash"))
}

function dismissOpenMenus(): void {
  if (!document.querySelector('[role="menu"]')) return
  // Close menus with an outside pointerdown. Do not synthesize Escape — FocusOverlay
  // and other window key handlers would treat that as a real dismiss.
  document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }))
}
let loadGeneration = 0
let disposed = false

provide(registerPreviewActionsKey, actions => { registeredActions.value = actions })

const request = computed<FileResourceRequest | undefined>(() => {
  if (props.resourceRequest) return { ...props.resourceRequest, target: { ...props.resourceRequest.target } }
  return isLocalResource.value && resourceContext.value && props.content
    ? { ...resourceContext.value, target: { ...resourceContext.value.target }, uri: props.content }
    : undefined
})
const nonDataContent = computed(() =>
  props.content && /^data:/iu.test(props.content) ? undefined : props.content,
)

const resolvedName = computed(() => loadedName.value ?? props.filename)
const resolvedMime = computed(() => loadedMime.value ?? props.mimeType)
const format = computed(() =>
  resolvePreviewFormat(resolvedName.value ?? props.content ?? props.title ?? "", resolvedMime.value, props.kind, uiShell)
  ?? (isDirectUrl.value ? resolvePreviewFormat("", undefined, "image", uiShell) : undefined),
)
const kind = computed<PreviewKind | undefined>(() =>
  format.value ? (format.value.mediaKind ?? format.value.id) as PreviewKind : props.kind,
)
const activeBytes = computed(() => loadedBytes.value ?? props.data)
const csvEncoding = ref<CsvManualEncoding>()
const csvDataBytes = computed(() => {
  if (format.value?.id !== "csv") return undefined
  return activeBytes.value ?? (props.content?.startsWith("data:") ? decodeDataUrlBytes(props.content) : undefined)
})
const sourceText = computed(() => {
  if (csvEncoding.value !== undefined && csvDataBytes.value) {
    return decodePreviewText(csvDataBytes.value, format.value, { csvEncoding: csvEncoding.value, locale: locale.value })
  }
  if (props.text !== undefined) return props.text
  if (!format.value?.views.includes("source") && format.value?.payload !== "text") return undefined
  return activeBytes.value
    ? decodePreviewText(activeBytes.value, format.value, { locale: locale.value })
    : (props.content ? decodeDataUrlText(props.content, format.value, locale.value) : undefined)
})
const availableViews = computed(() => resolveAvailableViews(format.value, sourceText.value !== undefined))
const activeView = ref<PreviewView>(resolveInitialView(availableViews.value, Boolean(props.requestedLines)))
const activePluginContribution = computed(() => resolvePreviewContribution(activeView.value, uiShell))
const requestedLayout = ref<PreviewViewLayout>()
const measuredWidth = ref(0)
const viewLayout = computed(() => resolvePreviewLayout(format.value, requestedLayout.value, measuredWidth.value, props.mode))
const isSplit = computed(() => viewLayout.value === "split")
const canSplit = computed(() => Boolean(format.value?.splittable && sourceText.value !== undefined && props.mode !== "dialog"))
const sourceBlockRanges = computed(() =>
  props.mode === "inline" && format.value?.id === "markdown" && sourceText.value !== undefined
    ? markdownBlockRanges(sourceText.value)
    : undefined,
)
/** Source line at the top of the last pane the reader used, restored when lenses change. */
const pinnedLine = ref<number | undefined>(props.requestedLines?.start)
const blockCommentRanges = ref<{ start: number; end: number }[]>([])
useResizeObserver(root, entries => { measuredWidth.value = entries[0]?.contentRect.width ?? 0 })
useResizeObserver(mediaCanvas, entries => {
  const rect = entries[0]?.contentRect
  mediaCanvasSize.value = { width: rect?.width ?? 0, height: rect?.height ?? 0 }
})

function ensureBlobUrl(): string | undefined {
  if (props.content) return props.content
  if (generatedBlobUrl.value) return generatedBlobUrl.value
  if (!activeBytes.value) return undefined
  generatedBlobUrl.value = URL.createObjectURL(new Blob([new Uint8Array(activeBytes.value)], { type: resolvedMime.value }))
  return generatedBlobUrl.value
}

watch([() => props.content, () => props.data], () => {
  csvEncoding.value = undefined
})
watch([
  nonDataContent,
  () => props.basePath,
  () => request.value?.uri,
  () => props.kind,
  () => props.filename,
  () => props.source?.sessionId,
  () => props.source?.entryId,
  () => props.source?.itemId,
  format,
], () => {
  csvEncoding.value = undefined
  requestedLayout.value = undefined
  pinnedLine.value = props.requestedLines?.start
  blockCommentRanges.value = []
  activeView.value = resolveInitialView(availableViews.value, Boolean(props.requestedLines))
})
watch(availableViews, views => {
  if (!views.includes(activeView.value)) activeView.value = resolveInitialView(views, Boolean(props.requestedLines))
})
watch(activeView, view => {
  if ((URL_VIEWS.has(view) || resolvePreviewContribution(view, uiShell)?.format.payload === "url") && !isLocalResource.value) ensureBlobUrl()
}, { immediate: true })

const url = computed(() => isLocalResource.value ? loadedUrl.value : (props.content || generatedBlobUrl.value))
const ready = computed(() => Boolean(url.value) || sourceText.value !== undefined || activeBytes.value !== undefined)
const canPickColor = computed(() => Boolean(ready.value && (client.application?.capturePage || client.application?.pickScreenColor) && activeView.value !== "audio"))
const canFullscreen = computed(() => Boolean((ready.value && (activeView.value === "image" || activeView.value === "video")) || isFullscreen.value))
const videoRotatedBounds = computed(() => {
  if (videoRotation.value % 180 === 0 || mediaCanvasSize.value.width <= 0) return null
  const height = props.mode === "inline" && !isFullscreen.value ? 384 : mediaCanvasSize.value.height
  return height > 0 ? { width: height, height: mediaCanvasSize.value.width } : null
})
const videoStyle = computed(() => ({
  ...(videoRotatedBounds.value ? { width: `${videoRotatedBounds.value.width}px`, height: `${videoRotatedBounds.value.height}px` } : {}),
  ...(videoRotation.value ? { transform: `rotate(${videoRotation.value}deg)` } : {}),
}))
const rotateVideo = (delta: 90 | -90) => { videoRotation.value = (((videoRotation.value + delta) % 360) + 360) % 360 as 0 | 90 | 180 | 270 }
watch([url, () => activeView.value === "video"], () => { videoRotation.value = 0 })

useEventListener(document, "fullscreenchange", () => {
  nativeFullscreen.value = Boolean(root.value && document.fullscreenElement === root.value)
})
useEventListener(document, "pointerdown", event => {
  if (isSplitterTarget(event.target)) iframeMasked.value = true
}, { capture: true })
useEventListener(document, ["pointerup", "pointercancel"], () => { iframeMasked.value = false }, { capture: true })
useEventListener(window, "blur", dismissOpenMenus)

async function exitFullscreen(): Promise<void> {
  fallbackFullscreen.value = false
  if (!root.value || document.fullscreenElement !== root.value) { nativeFullscreen.value = false; return }
  try { await document.exitFullscreen() } catch { /* Sync state below. */ }
  nativeFullscreen.value = document.fullscreenElement === root.value
}

async function toggleFullscreen(): Promise<void> {
  if (isFullscreen.value) return exitFullscreen()
  const element = root.value
  if (element && typeof element.requestFullscreen === "function" && document.fullscreenEnabled !== false) {
    try {
      await element.requestFullscreen()
      nativeFullscreen.value = document.fullscreenElement === element
      return
    } catch { /* Fall back to fixed viewport overlay below. */ }
  }
  fallbackFullscreen.value = true
}
const isLocalFile = computed(() => Boolean((loadedCanOpen.value ?? props.canOpen) && request.value))
const canOpenResource = computed(() => Boolean(isLocalFile.value && filesApi.value?.openResource))
const canRevealResource = computed(() => Boolean(isLocalFile.value && filesApi.value?.revealResource))
const newWindow = useOpenInNewWindow()
const canShowInNewWindow = computed(() => Boolean(
  newWindow.canOpen()
  && !layout?.shellScope.panel?.id.startsWith("preview:")
  && ready.value
  && (format.value?.mediaKind || (kind.value && !request.value)),
))
const canDownload = computed(() => Boolean(url.value || activeBytes.value))
const canInspect = computed(() => Boolean(client.application?.devtools?.inspect))
const revealLabel = computed(() => revealResourceLabel(client.platform, t))
const previewContext = shallowRef<{ selectedText: string; point: { x: number; y: number } }>({ selectedText: "", point: { x: 0, y: 0 } })

function preparePreviewMenu(event: Event): void {
  const selectedText = window.getSelection()?.toString() ?? ""
  const point = event instanceof MouseEvent ? { x: event.clientX, y: event.clientY } : { x: 0, y: 0 }
  previewContext.value = { selectedText, point }
}
const title = computed(() => props.title || resolvedName.value || previewDefaultTitle(kind.value, t, uiShell))
const filename = computed(() =>
  resolvedName.value
  ?? (isLocalResource.value ? props.content : props.title)
  ?? (format.value?.extensions?.[0] ? `preview.${format.value.extensions[0]}` : props.content),
)
const previewRouteAvailable = computed(() => {
  const name = router.currentRoute.value.name
  return name === "session" || name === "workspace-agent" || name === "machine-control"
})
const rightTabLabel = computed(() => t(layout?.compact && previewRouteAvailable.value ? "mobileViews.open" : "mermaid.showInRightTab"))
const compact = computed(() => props.mode === "inline" || props.mode === "dialog")
const resolvedFilePath = computed(() => {
  if (props.basePath) return props.basePath
  const raw = (request.value?.uri ?? (isLocalResource.value ? props.content : undefined))?.split(/[?#]/u, 1)[0]
  return raw ? raw.replace(/^file:\/\/\/?(?=[a-z]:\/|\/)/iu, "") : (props.filename && /[\\/]/u.test(props.filename) ? props.filename : undefined)
})
const viewerTargetPrefix = computed(() => `preview:${injectedEntryId.value ? `${injectedEntryId.value}/` : ""}${props.basePath || request.value?.uri || props.source?.itemId || resolvedName.value || props.content || title.value}`)
const commentsAvailable = computed(() => Boolean(sessionId.value && machine))
/** Each lens owns its own comment space, so source lines and rendered blocks never collide. */
function commentTargetFor(view: PreviewView): PreviewCommentTarget | undefined {
  if (!commentsAvailable.value || !sessionId.value) return undefined
  if (!resolvePreviewCommentKind(format.value, view, props.mode)) return undefined
  return {
    sessionId: sessionId.value,
    targetKey: `${viewerTargetPrefix.value}:${view}`,
    displayTitle: props.filename?.split(/[\\/]/u).at(-1) ?? resolvedName.value ?? title.value,
    filePath: resolvedFilePath.value,
    window: request.value ? { kind: "resource", item: { request: request.value, title: props.title || resolvedName.value, source: resolvedSource() } } : { kind: "preview", item: descriptor() },
  }
}
const inlineComments = getActivePinia() ? useInlineCommentsStore() : undefined
const activeCommentTarget = computed(() => commentTargetFor(activeView.value))
const markdownCommentTarget = computed(() => commentTargetFor("markdown"))
const sourceCommentTarget = computed(() => commentTargetFor("source"))
const commentRailSessionId = computed(() => (isSplit.value ? markdownCommentTarget.value ?? sourceCommentTarget.value : activeCommentTarget.value)?.sessionId)
const commentRailTargetKeys = computed(() => {
  const candidates = isSplit.value ? [markdownCommentTarget.value, sourceCommentTarget.value] : [activeCommentTarget.value]
  return [...new Set(candidates.flatMap(target => target ? [target.targetKey] : []))]
})
const canShowCommentRail = computed(() => Boolean(ready.value && inlineComments && commentRailSessionId.value && commentRailTargetKeys.value.length))
const commentRailThreads = computed(() => {
  if (!inlineComments || !commentRailSessionId.value || !commentRailTargetKeys.value.length) return []
  const keys = new Set(commentRailTargetKeys.value)
  return inlineComments.threadsForSession(commentRailSessionId.value).filter(thread => keys.has(thread.anchor.targetKey))
})
const commentRailOpen = ref(false)
watch(() => commentRailThreads.value.length, (next, prev = 0) => {
  if (next > prev) commentRailOpen.value = true
}, { immediate: true })
watch(() => inlineComments?.activeThreadId ?? null, id => {
  if (id && commentRailThreads.value.some(thread => thread.id === id)) commentRailOpen.value = true
})
const commentKind = computed(() => (commentsAvailable.value ? resolvePreviewCommentKind(format.value, activeView.value, props.mode) : undefined))
const canToggleRegionComment = computed(() => Boolean(ready.value && activeCommentTarget.value && commentKind.value === "region"))
const toolbarActions = computed<PreviewToolbarAction[]>(() => [
  ...registeredActions.value,
  ...(activeView.value === "video"
    ? [
        { id: "rotate-left", icon: RotateCcwSquare, label: t("mermaid.rotateLeft"), onClick: () => rotateVideo(-90) },
        { id: "rotate-right", icon: RotateCwSquare, label: t("mermaid.rotateRight"), onClick: () => rotateVideo(90) },
      ]
    : []),
  ...(canPickColor.value
    ? [{
        id: "color-picker",
        icon: Pipette,
        label: t("mermaid.pickColor"),
        pressed: pickingColor.value,
        onClick: () => {
          pickingColor.value = !pickingColor.value
          if (pickingColor.value) commentMode.value = false
        },
      }]
    : []),
  ...(canToggleRegionComment.value
    ? [{
        id: "comment-mode",
        icon: MessageSquarePlus,
        label: t("mermaid.commentRegion"),
        pressed: commentMode.value,
        onClick: () => {
          commentMode.value = !commentMode.value
          if (commentMode.value) pickingColor.value = false
        },
      }]
    : []),
  ...(canShowCommentRail.value
    ? [{
        id: "comments-rail",
        icon: MessageSquare,
        label: t(commentRailOpen.value ? "inlineComments.hidePanel" : "inlineComments.showPanel"),
        pressed: commentRailOpen.value,
        onClick: () => { commentRailOpen.value = !commentRailOpen.value },
      }]
    : []),
])
watch([canToggleRegionComment, viewerTargetPrefix], ([canToggle], [, prevPrefix]) => {
  if (!canToggle || (prevPrefix !== undefined && viewerTargetPrefix.value !== prevPrefix)) {
    commentMode.value = false
  }
})
watch([canPickColor, viewerTargetPrefix], ([canPick], [, prevPrefix]) => {
  if (!canPick || (prevPrefix !== undefined && viewerTargetPrefix.value !== prevPrefix)) {
    pickingColor.value = false
  }
})
onKeyStroke("Escape", event => {
  if (event.defaultPrevented) return
  if (commentMode.value) {
    event.preventDefault()
    commentMode.value = false
  } else if (fallbackFullscreen.value) {
    event.preventDefault()
    fallbackFullscreen.value = false
  }
})
watch([pendingCommentLocate, ready, availableViews], ([req, isReady, views]) => {
  if (!req || !isReady || props.mode !== "tab" || (req.sessionId && req.sessionId !== sessionId.value)) return
  const prefix = `${viewerTargetPrefix.value}:`
  if (!req.comment.targetKey.startsWith(prefix)) return
  const targetView = req.comment.targetKey.slice(prefix.length) as PreviewView
  if (!isSplit.value && views.includes(targetView) && activeView.value !== targetView) activeView.value = targetView
}, { immediate: true })

useDocumentScrollSync({
  enabled: () => isSplit.value,
  source: () => sourcePane.value ?? undefined,
  preview: () => markdownPane.value ?? undefined,
  onAnchor: line => { pinnedLine.value = line },
})

watch([isSplit, activeView], async () => {
  const line = pinnedLine.value
  if (line === undefined) return
  await nextTick()
  markdownPane.value?.scrollToLine(line)
  sourcePane.value?.scrollToLine(line)
})

function selectView(view: PreviewView): void {
  requestedLayout.value = "single"
  activeView.value = view
}

function selectLayout(next: PreviewViewLayout): void {
  requestedLayout.value = next
}

function onPaneScroll(line: number): void {
  pinnedLine.value = line
}

function restorePinnedLine(): void {
  const line = pinnedLine.value
  if (line === undefined) return
  void nextTick(() => { markdownPane.value?.scrollToLine(line) })
}

function clearLoadedUrl(): void {
  if (loadedUrl.value) URL.revokeObjectURL(loadedUrl.value)
  loadedUrl.value = undefined
  loadedBytes.value = undefined
  loadedMime.value = undefined
  loadedName.value = undefined
  loadedCanOpen.value = undefined
}

function loadResource(): void {
  const version = ++loadGeneration
  clearLoadedUrl()
  csvEncoding.value = undefined
  loadError.value = undefined
  actionError.value = undefined
  if (!isLocalResource.value) return
  if (!filesApi.value || !request.value) { loadError.value = t("files.resourceUnavailable"); return }
  void filesApi.value.readResource(request.value).then(result => {
    if (disposed || version !== loadGeneration) return
    if (!resolvePreviewFormat(result.name, result.mimeType, undefined, uiShell)) throw new Error(t("files.previewUnavailable"))
    loadedName.value = result.name
    loadedCanOpen.value = result.canOpen
    loadedMime.value = result.mimeType
    loadedBytes.value = result.data
    loadedUrl.value = URL.createObjectURL(new Blob([new Uint8Array(result.data)], { type: result.mimeType }))
  }).catch(reason => {
    if (!disposed && version === loadGeneration) loadError.value = reason instanceof Error ? reason.message : String(reason)
  })
}
// Session activity can rebuild the same file target. Keep the current read and blob URL in that case.
watchImmediate([() => props.content, () => props.kind, () => JSON.stringify(request.value), filesApi], loadResource)

function resolvedSource(): PreviewSource {
  return {
    sessionId: sessionId.value,
    entryId: props.source?.entryId ?? injectedEntryId.value,
    itemId: props.source?.itemId,
  }
}

function descriptor(): PreviewDescriptor {
  const resolvedKind = (format.value?.mediaKind ?? kind.value ?? "image") as PreviewKind
  const localSourceContent = props.resourceRequest?.uri ?? (isLocalResource.value ? props.content : undefined)
  const resolvedContent = localSourceContent ?? url.value
  return {
    kind: resolvedKind,
    content: resolvedContent,
    text: resolvedContent ? undefined : sourceText.value,
    title: props.title || undefined,
    mimeType: resolvedMime.value,
    source: resolvedSource(),
    resourceRequest: request.value ? { ...request.value, target: { ...request.value.target } } : undefined,
  }
}

async function showFocused(): Promise<void> {
  await focusPreview(descriptor())
}

function showInRightTab(): void {
  openPreviewFromAction(descriptor())
}

function showInNewWindow(): void {
  const raw = descriptor()
  // Strip window-scoped local grants so the new window re-issues its own session read grant.
  const item: PreviewDescriptor = raw.resourceRequest?.target.kind === "local"
    ? {
        ...raw,
        resourceRequest: {
          ...raw.resourceRequest,
          target: { kind: "local" },
        },
      }
    : raw
  const targetSessionId = item.source?.sessionId || item.resourceRequest?.sessionId
  const machineTarget = item.resourceRequest?.target.kind === "machine" ? item.resourceRequest.target : undefined
  const current = router.currentRoute.value
  const destination = targetSessionId
    ? { name: "session", params: { sessionId: targetSessionId } }
    : { path: current.path || "/", query: current.query }
  newWindow.openRoute(destination, {
    mode: "chromeless",
    teamId: machineTarget?.teamId,
    machineId: machineTarget?.machineId,
    panel: {
      id: "preview:popout",
      state: {
        ...(item.title ? { title: item.title } : {}),
        request: { kind: "preview", item },
      },
    },
  })
}

async function locateOriginal(): Promise<void> {
  if (props.mode === "tab") layout?.closeCompactPanel()
  const src = resolvedSource()
  const target = props.resourceRequest?.uri ?? props.content ?? props.text ?? ""
  await locatePreviewInMainView(target, src)
}

function download(): Promise<void> {
  return runAction(() => downloadPreview(client, {
    name: resolvedName.value ?? title.value,
    data: activeBytes.value,
    mimeType: resolvedMime.value,
    url: () => url.value || ensureBlobUrl(),
  }, t("files.resourceUnavailable")))
}

async function runResourceAction(method: "openResource" | "revealResource"): Promise<void> {
  const handler = filesApi.value?.[method]
  if (!isLocalFile.value || !handler) return
  return runAction(() => handler(request.value!))
}

async function runAction(task: () => Promise<void>): Promise<void> {
  const version = loadGeneration
  actionError.value = undefined
  try { await task() }
  catch (reason) { if (!disposed && version === loadGeneration) actionError.value = reason instanceof Error ? reason.message : String(reason) }
}

onBeforeUnmount(() => {
  disposed = true
  ++loadGeneration
  void exitFullscreen()
  clearLoadedUrl()
  if (generatedBlobUrl.value) URL.revokeObjectURL(generatedBlobUrl.value)
})
</script>

<template>
  <div
    ref="root"
    :data-preview="mode === 'inline' && locateAnchor ? source?.itemId : undefined"
    :data-preview-mode="mode"
    :data-preview-content="content || text || undefined"
    :data-preview-kind="kind ?? 'source'"
    :data-preview-fullscreen="isFullscreen ? 'true' : undefined"
    class="ui-preview relative flex flex-col overflow-hidden bg-ui-surface text-ui-text"
    :class="nativeFullscreen
      ? 'h-full w-full max-h-none rounded-none border-0 bg-ui-canvas'
      : fallbackFullscreen
        ? 'fixed inset-0 z-50 h-dvh w-dvw max-h-none rounded-none border-0 bg-ui-canvas'
        : mode === 'dialog' ? 'max-h-[60vh]' : mode === 'inline' ? 'rounded-xl border border-ui-border' : 'min-h-0 flex-1 rounded-xl border border-ui-border'"
  >
    <PreviewToolbar
      :mode="mode"
      :title="title"
      :title-tooltip="basePath ?? request?.uri ?? title"
      :actions="ready ? toolbarActions : []"
      :views="ready ? availableViews : []"
      :active-view="activeView"
      :layout="viewLayout"
      :can-split="ready && canSplit"
      :can-focus="ready"
      :can-fullscreen="canFullscreen"
      :fullscreen="isFullscreen"
      :portal-to="isFullscreen ? (root ?? undefined) : undefined"
      :can-download="canDownload"
      :can-open="Boolean(ready && canOpenResource)"
      :can-reveal="Boolean(ready && canRevealResource)"
      :can-show-in-right-tab="ready"
      :can-show-in-new-window="canShowInNewWindow"
      :can-locate-message="ready"
      :right-tab-label="rightTabLabel"
      @select-view="selectView"
      @select-layout="selectLayout"
      @focus="showFocused"
      @toggle-fullscreen="toggleFullscreen"
      @download="download"
      @open="runResourceAction('openResource')"
      @reveal="runResourceAction('revealResource')"
      @show-in-right-tab="showInRightTab"
      @show-in-new-window="showInNewWindow"
      @locate-message="locateOriginal"
    />
    <UiContextMenu
      v-if="ready"
      :label="title"
      menu-class="w-52"
      trigger-class="relative flex min-h-0 flex-1 flex-col"
      :touch-long-press="false"
      :before-open="preparePreviewMenu"
      :portal-to="isFullscreen ? (root ?? undefined) : undefined"
    >
      <div ref="surface" data-preview-surface class="relative flex min-h-0 flex-1 flex-col">
        <p v-if="actionError" role="alert" class="m-0 shrink-0 px-3 py-2 text-sm text-ui-danger">{{ actionError }}</p>
        <div class="flex min-h-0 flex-1 flex-row">
          <div class="flex min-h-0 min-w-0 flex-1" :class="[isSplit ? 'flex-row' : 'flex-col', isSplit && mode === 'inline' && 'max-h-[60vh]']">
          <template v-if="isSplit">
            <CodeSourcePreview
              ref="sourcePane"
              class="min-w-0 flex-1"
              :content="sourceText ?? ''"
              :filename="filename"
              :requested-lines="requestedLines"
              :comment-target="sourceCommentTarget"
              :comment-ranges="blockCommentRanges"
              :block-ranges="sourceBlockRanges"
            />
            <div class="w-px shrink-0 bg-ui-border" role="separator" aria-orientation="vertical" data-preview-split />
            <MarkdownPreview
              ref="markdownPane"
              data-markdown-preview
              class="min-w-0 flex-1"
              :text="sourceText ?? ''"
              :api="filesApi"
              :base-path="basePath"
              :comment-target="markdownCommentTarget"
              @scroll="onPaneScroll"
              @ranges="blockCommentRanges = $event"
              @ready="restorePinnedLine"
            />
          </template>
          <template v-else>
            <CodeSourcePreview v-if="activeView === 'source' && sourceText !== undefined" :content="sourceText" :filename="filename" :requested-lines="requestedLines" :compact="compact" :comment-target="activeCommentTarget" :comment-ranges="blockCommentRanges" :block-ranges="sourceBlockRanges" />
            <HtmlPreview v-else-if="activeView === 'html' && sourceText !== undefined" :html="sourceText" :title="title" :compact="compact" :masked="iframeMasked" @focus="dismissOpenMenus" />
            <MarkdownPreview v-else-if="activeView === 'markdown' && sourceText !== undefined" data-markdown-preview :text="sourceText" :api="filesApi" :base-path="basePath" :compact="compact" :comment-target="markdownCommentTarget" @scroll="onPaneScroll" />
            <component
              :is="activePluginContribution.viewer"
              v-else-if="activePluginContribution && (activePluginContribution.format.payload === 'text' ? sourceText !== undefined : activePluginContribution.format.payload === 'binary' ? Boolean(activeBytes) : Boolean(url))"
              :mode="mode"
              :title="title"
              :text="sourceText"
              :content="url"
              :data="activeBytes"
              :mime-type="resolvedMime"
              :filename="filename"
              :loading="loading"
              :comment-target="activeCommentTarget"
              :comment-mode="commentMode"
            />
            <ImagePreview v-else-if="activeView === 'image' && url" :src="url" :alt="alt || title" :mode="mode" :fullscreen="isFullscreen" :svg-source="format?.id === 'svg' ? sourceText : undefined" :comment-target="activeCommentTarget" :comment-mode="commentMode" @focus="showFocused" />
            <ModelPreview v-else-if="activeView === 'model' && (url || activeBytes)" :src="url ?? ''" :data="activeBytes" :mime-type="resolvedMime" :filename="filename" :mode="mode" />
            <OfficePreview v-else-if="isOfficeView(activeView) && (url || activeBytes)" :kind="activeView" :src="url ?? ''" :data="activeBytes" :mode="mode" />
            <CsvPreview v-else-if="activeView === 'csv' && (url || csvDataBytes)" v-model:encoding="csvEncoding" :src="url ?? ''" :data="csvDataBytes" :mode="mode" :title="title" :local-actions="canOpenResource || canRevealResource" />
            <div v-else-if="(activeView === 'audio' || activeView === 'video') && url" ref="mediaCanvas" data-preview-canvas class="relative flex flex-1 items-center justify-center overflow-hidden p-4" :class="isFullscreen || mode !== 'inline' ? 'min-h-0' : activeView === 'audio' ? 'min-h-20' : 'min-h-44'">
              <div data-preview-stage class="flex h-full min-h-0 w-full items-center justify-center" :style="videoRotatedBounds && mode === 'inline' && !isFullscreen ? { height: `${videoRotatedBounds.width}px` } : undefined">
                <audio v-if="activeView === 'audio'" :src="url" controls preload="metadata" class="w-full max-w-md" />
                <video
                  v-else
                  :src="url"
                  controls
                  preload="metadata"
                  playsinline
                  :data-media-rotation="videoRotation"
                  class="block rounded object-contain"
                  :class="videoRotatedBounds ? 'max-h-none max-w-none shrink-0' : ['w-full', mode === 'inline' && !isFullscreen ? 'max-h-96' : 'h-full max-h-full']"
                  :style="videoStyle"
                />
              </div>
            </div>
          </template>
          </div>
          <InlineCommentRail
            v-if="commentRailOpen && canShowCommentRail && commentRailSessionId"
            :session-id="commentRailSessionId"
            :target-keys="commentRailTargetKeys"
            :class="compact ? 'max-h-[60vh]' : ''"
          />
        </div>
        <ColorPickerLoupe v-if="canPickColor" v-model:open="pickingColor" :target="surface" />
      </div>
      <template #menu>
        <UiMenuItem v-if="previewContext.selectedText" :icon="Copy" data-preview-menu-action="copy-selection" @select="copyClipboardText(previewContext.selectedText)">{{ t("agent.contextMenu.copy") }}</UiMenuItem>
        <UiMenuItem v-if="sourceText !== undefined" :icon="Copy" data-preview-menu-action="copy-source" @select="copyClipboardText(sourceText)">{{ t("contextMenu.copySource") }}</UiMenuItem>
        <template v-if="availableViews.length > 1">
          <UiMenuSeparator v-if="previewContext.selectedText || sourceText !== undefined" />
          <UiMenuItem
            v-for="view in availableViews"
            :key="view"
            :icon="view === 'source' ? FileCode : Eye"
            :disabled="!isSplit && activeView === view"
            :data-preview-menu-action="`view-${view}`"
            @select="selectView(view)"
          >{{ t(view === "source" ? "files.viewSource" : "files.preview") }}</UiMenuItem>
        </template>
        <UiMenuSeparator v-if="previewContext.selectedText || sourceText !== undefined || availableViews.length > 1" />
        <UiMenuItem v-if="mode === 'inline'" :icon="Maximize2" data-preview-menu-action="focus" @select="showFocused">{{ t("mermaid.focus") }}</UiMenuItem>
        <UiMenuItem v-if="mode !== 'inline' && mode !== 'dialog'" :icon="LocateFixed" data-preview-menu-action="locate" @select="locateOriginal">{{ t("mermaid.locateMessage") }}</UiMenuItem>
        <UiMenuItem v-if="mode !== 'tab' && mode !== 'dialog'" :icon="PanelRight" data-preview-menu-action="right-tab" @select="showInRightTab">{{ rightTabLabel }}</UiMenuItem>
        <UiMenuItem v-if="canShowInNewWindow && mode !== 'dialog'" :icon="AppWindow" data-preview-menu-action="new-window" @select="showInNewWindow">{{ t("mermaid.showInNewWindow") }}</UiMenuItem>
        <UiMenuItem v-if="canRevealResource && mode !== 'dialog'" :icon="FolderOpen" data-preview-menu-action="reveal" @select="runResourceAction('revealResource')">{{ revealLabel }}</UiMenuItem>
        <UiMenuItem v-if="canOpenResource && mode !== 'dialog'" :icon="ExternalLink" data-preview-menu-action="open" @select="runResourceAction('openResource')">{{ t("files.openResource") }}</UiMenuItem>
        <UiMenuItem v-if="!canOpenResource && !canRevealResource && canDownload && mode !== 'dialog'" :icon="Download" data-preview-menu-action="download" @select="download">{{ t("files.downloadResource") }}</UiMenuItem>
        <template v-if="canInspect">
          <UiMenuSeparator />
          <UiMenuItem :icon="SquareCode" data-preview-menu-action="inspect" @select="client.application?.devtools?.inspect?.(previewContext.point).catch(() => {})">{{ t("agent.contextMenu.inspect") }}</UiMenuItem>
        </template>
      </template>
    </UiContextMenu>
    <div v-else class="flex items-center gap-2 p-3 text-sm text-ui-text-muted">
      <button v-if="loadError" type="button" class="ui-button" :title="`${loadError} — ${t('files.retry')}`" @click="loadResource">{{ alt || title || loadError }}</button>
      <span v-else>{{ t("files.loadingResource") }}</span>
    </div>
  </div>
</template>
