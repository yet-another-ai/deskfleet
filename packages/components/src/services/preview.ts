import type { FileResourceRequest } from "@deskfleet/client/files"
import { peek } from "injeca"
import { type Component, type ComputedRef, type InjectionKey } from "vue"
import { getActiveUiShell, type UiShellHandle } from "../core/container.ts"
import { previewSdkKey, type PreviewContribution } from "../sdk/preview.ts"
import { decodeCsvText, type CsvManualEncoding } from "./csv-preview.ts"

export type OfficePreviewKind = "docx" | "xlsx" | "pptx"
export type BuiltinPreviewView = "source" | "markdown" | "html" | "image" | "audio" | "video" | "model" | "csv" | OfficePreviewKind
export type PreviewView = BuiltinPreviewView | (string & {})
export type PreviewKind = Exclude<BuiltinPreviewView, "source"> | (string & {})
export type MediaPreviewKind = "image" | "audio" | "video" | "model" | "csv" | "pdf" | OfficePreviewKind
export type PreviewMode = "inline" | "focus" | "tab" | "dialog"
export type PreviewCommentKind = "lines" | "region" | "blocks"
/** One lens at a time, or both lenses side by side for splittable formats. */
export type PreviewViewLayout = "single" | "split"
/** Minimum viewer width that still leaves both split panes readable. */
export const PREVIEW_SPLIT_MIN_WIDTH = 640

export type PreviewCommentWindow =
  | { kind: "preview"; item: PreviewDescriptor }
  | { kind: "resource"; item: { request: FileResourceRequest; title?: string; source?: PreviewSource } }

export interface PreviewCommentTarget { sessionId: string; targetKey: string; displayTitle: string; filePath?: string; window?: PreviewCommentWindow }

export interface PreviewFormat {
  id: string
  mediaKind?: MediaPreviewKind
  payload?: "text" | "binary" | "url"
  mimes?: readonly string[]
  mimePrefixes?: readonly string[]
  extensions?: readonly string[]
  /** Supported views in priority order; views[0] is the default without a #L anchor. */
  views: readonly PreviewView[]
  /** Formats with a rendered lens and a source lens can show both at once in wide surfaces. */
  splittable?: boolean
  comments?: Partial<Record<string, PreviewCommentKind>>
}

export const BUILTIN_PREVIEW_FORMATS: readonly PreviewFormat[] = [
  { id: "markdown", payload: "text", mimes: ["text/markdown"], extensions: ["md", "markdown"], views: ["markdown", "source"], splittable: true, comments: { markdown: "blocks" } },
  { id: "html", payload: "text", mimes: ["text/html"], extensions: ["html", "htm"], views: ["source", "html"] },
  { id: "svg", payload: "url", mediaKind: "image", mimes: ["image/svg+xml"], extensions: ["svg"], views: ["image", "source"], comments: { image: "region" } },
  { id: "csv", payload: "binary", mediaKind: "csv", mimes: ["text/csv"], extensions: ["csv"], views: ["csv", "source"] },
  { id: "image", payload: "url", mediaKind: "image", mimePrefixes: ["image/"], extensions: ["apng", "avif", "bmp", "gif", "ico", "jpeg", "jpg", "png", "webp"], views: ["image"], comments: { image: "region" } },
  { id: "audio", payload: "url", mediaKind: "audio", mimePrefixes: ["audio/"], extensions: ["aac", "flac", "m4a", "mp3", "oga", "ogg", "opus", "wav", "weba"], views: ["audio"] },
  { id: "video", payload: "url", mediaKind: "video", mimePrefixes: ["video/"], extensions: ["m4v", "mov", "mp4", "ogv", "webm"], views: ["video"] },
  { id: "model", payload: "url", mediaKind: "model", mimePrefixes: ["model/"], extensions: ["3mf", "fbx", "glb", "gltf", "obj", "stl"], views: ["model"] },
  { id: "docx", payload: "url", mediaKind: "docx", mimes: ["application/vnd.openxmlformats-officedocument.wordprocessingml.document"], extensions: ["docx"], views: ["docx"] },
  { id: "xlsx", payload: "url", mediaKind: "xlsx", mimes: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"], extensions: ["xlsx"], views: ["xlsx"] },
  { id: "pptx", payload: "url", mediaKind: "pptx", mimes: ["application/vnd.openxmlformats-officedocument.presentationml.presentation"], extensions: ["pptx"], views: ["pptx"] },
]

export function getRegisteredPreviewContributions(shell: UiShellHandle | undefined = getActiveUiShell()): readonly PreviewContribution[] {
  if (!shell) return []
  const resolved = peek(shell.container, previewSdkKey)
  return resolved.kind === "resolved" ? resolved.value.contributions.value : []
}

export function resolvePreviewContribution(
  id: string | undefined | null,
  shell?: UiShellHandle,
): PreviewContribution | undefined {
  if (!id) return undefined
  return getRegisteredPreviewContributions(shell).find(entry => entry.id === id)
}

export function resolveMarkdownCodePreview(
  language: string | undefined | null,
  shell?: UiShellHandle,
): PreviewContribution | undefined {
  const normalized = language?.trim().toLowerCase()
  if (!normalized) return undefined
  return getRegisteredPreviewContributions(shell).find(
    entry => entry.markdown !== false && entry.markdown.codeLanguages.some(lang => lang.toLowerCase() === normalized),
  )
}

function contributionToFormat(contribution: PreviewContribution): PreviewFormat {
  const views: PreviewView[] = contribution.format.includeSourceView
    ? [contribution.id, "source"]
    : [contribution.id]
  return {
    id: contribution.id,
    payload: contribution.format.payload,
    mediaKind: contribution.format.mediaKind,
    mimes: contribution.format.mimes,
    mimePrefixes: contribution.format.mimePrefixes,
    extensions: contribution.format.extensions,
    views,
    comments: contribution.comments
      ? { [contribution.id]: contribution.comments.selection }
      : undefined,
  }
}

function allPreviewFormats(shell?: UiShellHandle): readonly PreviewFormat[] {
  const dynamic = getRegisteredPreviewContributions(shell).map(contributionToFormat)
  return dynamic.length > 0 ? [...dynamic, ...BUILTIN_PREVIEW_FORMATS] : BUILTIN_PREVIEW_FORMATS
}

export function formatNeedsText(format: PreviewFormat | undefined): boolean {
  if (!format) return true
  return format.payload === "text" || format.views.includes("source")
}

export interface PreviewToolbarAction {
  id: string
  icon: Component
  label: string
  onClick: () => void
  pressed?: boolean
}

export const registerPreviewActionsKey: InjectionKey<(actions: PreviewToolbarAction[]) => void> = Symbol("registerPreviewActions")
export const conversationEntryIdKey: InjectionKey<ComputedRef<string | undefined>> = Symbol("conversationEntryId")
export const sessionConversationLinkKey: InjectionKey<(rawUrl: string) => boolean> = Symbol("sessionConversationLink")

export function previewDefaultTitle(
  kind: PreviewKind | undefined,
  t: (key: string, params?: Record<string, unknown>) => string,
  shell?: UiShellHandle,
): string {
  const contribution = resolvePreviewContribution(kind, shell)
  if (contribution) {
    return typeof contribution.format.defaultTitle === "function"
      ? contribution.format.defaultTitle()
      : contribution.format.defaultTitle
  }
  if (kind === "image") return t("agent.image")
  return t("agent.contentType", { type: kind ?? "file" })
}

export interface PreviewSource { sessionId?: string; entryId?: string; itemId?: string }

export interface PreviewDescriptor {
  kind: PreviewKind
  content?: string
  text?: string
  title?: string
  alt?: string
  mimeType?: string
  source?: PreviewSource
  resourceRequest?: FileResourceRequest
}

/** Local grants belong to one renderer document and cannot authorize another window. */
export function previewResourceRequestToQuery(request?: FileResourceRequest): Record<string, string | undefined> {
  const machine = request?.target.kind === "machine" ? request.target : undefined
  return {
    fileTarget: machine ? "machine" : undefined,
    fileTeamId: machine?.teamId,
    fileMachineId: machine?.machineId,
    fileSessionId: machine ? request?.sessionId : undefined,
    fileUri: machine ? request?.uri : undefined,
    fileBasePath: machine ? request?.basePath : undefined,
  }
}

/** Keep explicit scope on navigation; main/the daemon still authorize every request. */
export function previewResourceRequestFromQuery(get: (key: string) => unknown): FileResourceRequest | undefined {
  if (get("fileTarget") !== "machine") return undefined
  const text = (key: string) => {
    const value = get(key)
    return typeof value === "string" && value.length > 0 && value.length <= 32768 && !value.includes("\0") ? value : undefined
  }
  const teamId = text("fileTeamId"), machineId = text("fileMachineId")
  const sessionId = text("fileSessionId"), uri = text("fileUri")
  if (!teamId || !machineId || !sessionId || !uri) return undefined
  const request: FileResourceRequest = { target: { kind: "machine", teamId, machineId }, sessionId, uri }
  const rawBasePath = get("fileBasePath")
  if (rawBasePath !== undefined && rawBasePath !== null) {
    const basePath = text("fileBasePath")
    if (!basePath) return undefined
    request.basePath = basePath
  }
  return request
}

export function isPannablePreview(kind: PreviewKind): boolean {
  return kind === "image" || Boolean(resolvePreviewContribution(kind)?.format.pannable)
}

function formatFromMime(formats: readonly PreviewFormat[], mime?: string | null): PreviewFormat | undefined {
  if (!mime) return undefined
  const clean = mime.split(";")[0]!.trim().toLowerCase()
  return formats.find(f => f.mimes?.includes(clean))
    ?? formats.find(f => f.mimePrefixes?.some(prefix => clean.startsWith(prefix)))
}

function formatFromUri(formats: readonly PreviewFormat[], uri: string, explicitMime?: string | null, mediaOnly = false): PreviewFormat | undefined {
  const pick = (format?: PreviewFormat) => (format && (!mediaOnly || format.mediaKind) ? format : undefined)
  const fromExplicit = pick(formatFromMime(formats, explicitMime))
  if (fromExplicit) return fromExplicit
  const dataMatch = uri.match(/^data:([^;,]+)[;,]/iu)
  if (dataMatch) return pick(formatFromMime(formats, dataMatch[1]))
  const clean = uri.replace(/[?#].*$/u, "")
  const name = clean.split(/[\\/]/u).pop() ?? clean
  const dot = name.lastIndexOf(".")
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : undefined
  return ext ? pick(formats.find(f => f.extensions?.includes(ext))) : undefined
}

export function previewKindFromMime(mime?: string | null, shell?: UiShellHandle): MediaPreviewKind | undefined {
  return formatFromMime(allPreviewFormats(shell), mime)?.mediaKind
}

export function previewKindFromUri(uri: string, explicitMime?: string | null, shell?: UiShellHandle): MediaPreviewKind | undefined {
  return formatFromUri(allPreviewFormats(shell), uri, explicitMime, true)?.mediaKind
}

/** Rendered document lens for a referenced file, so conversations can inline Markdown. */
export function markdownPreviewKind(uri: string, explicitMime?: string | null, shell?: UiShellHandle): PreviewKind | undefined {
  return formatFromUri(allPreviewFormats(shell), uri, explicitMime)?.id === "markdown" ? "markdown" : undefined
}

export function resolvePreviewKind(content: string, explicitKind?: string | null, explicitMime?: string | null, shell?: UiShellHandle): PreviewKind {
  const formats = allPreviewFormats(shell)
  const explicit = explicitKind ? formats.find(f => f.id === explicitKind) : undefined
  if (explicit) return (explicit.mediaKind ?? explicit.id) as PreviewKind
  const fromUri = formatFromUri(formats, content, explicitMime, true)?.mediaKind
  if (fromUri) return fromUri
  if (/^(?:blob:|https?:\/\/)/iu.test(content)) return "image"
  const firstInlineText = getRegisteredPreviewContributions(shell).find(c => c.format.payload === "text")
  return firstInlineText?.id ?? "markdown"
}

export function resolvePreviewFormat(
  nameOrUri: string,
  explicitMime?: string | null,
  explicitKind?: string | null,
  shell?: UiShellHandle,
): PreviewFormat | undefined {
  const formats = allPreviewFormats(shell)
  const fromUri = formatFromUri(formats, nameOrUri, explicitMime)
  if (fromUri && (!explicitKind || fromUri.id === explicitKind || fromUri.mediaKind === explicitKind)) return fromUri
  return (explicitKind ? formats.find(f => f.id === explicitKind) : undefined) ?? fromUri
}

export function resolveAvailableViews(format: PreviewFormat | undefined, hasText: boolean): readonly PreviewView[] {
  const views = format?.views ?? (["source"] as const)
  const filtered = hasText ? views : views.filter(view => view !== "source")
  return filtered.length ? filtered : views
}

export function resolveInitialView(views: readonly PreviewView[], hasLineAnchor: boolean): PreviewView {
  return (hasLineAnchor && views.includes("source")) ? "source" : (views[0] ?? "source")
}

/**
 * Resolves the two-lens layout. Auto-split needs enough width for two readable
 * panes; inline embeds and dialogs never split, and an explicit choice wins.
 */
export function resolvePreviewLayout(
  format: PreviewFormat | undefined,
  requested: PreviewViewLayout | undefined,
  width: number,
  mode: PreviewMode,
): PreviewViewLayout {
  const splittable = Boolean(format?.splittable) && format?.views.length === 2 && format.views.includes("source")
  if (!splittable || mode === "dialog") return "single"
  if (requested) return requested
  return Number.isFinite(width) && width >= PREVIEW_SPLIT_MIN_WIDTH ? "split" : "single"
}

export function resolvePreviewCommentKind(format: PreviewFormat | undefined, view: PreviewView, mode: PreviewMode): PreviewCommentKind | undefined {
  const documentBlocks = format?.comments?.markdown === "blocks"
  if (view === "source") {
    if (mode === "tab") return "lines"
    // Inline Markdown source selects blocks; other inline sources stay read-only.
    return mode === "inline" && documentBlocks ? "blocks" : undefined
  }
  const kind = format?.comments?.[view]
  if (!kind) return undefined
  // Focus and standalone windows defer commenting until an inline comment input
  // UI exists. Rendered document blocks post to the composer, which is visible
  // in tab and inline modes.
  if (mode === "tab") return kind
  return mode === "inline" && kind === "blocks" ? kind : undefined
}

const utf8Decoder = new TextDecoder("utf-8", { fatal: true })

export function decodeUtf8Text(data: Uint8Array): string | undefined {
  try {
    const text = utf8Decoder.decode(data)
    return text.includes("\0") ? undefined : text
  } catch { return undefined }
}

export function decodePreviewText(
  data: Uint8Array,
  format?: PreviewFormat,
  csvEncoding?: CsvManualEncoding,
): string | undefined {
  return format?.id === "csv" ? decodeCsvText(data, { encoding: csvEncoding }) : decodeUtf8Text(data)
}

export function decodeDataUrlBytes(url: string): Uint8Array | undefined {
  const comma = url.startsWith("data:") ? url.indexOf(",") : -1
  if (comma < 0) return undefined
  const body = url.slice(comma + 1)
  try {
    if (url.slice(5, comma).includes(";base64")) {
      const binary = atob(body)
      const bytes = new Uint8Array(binary.length)
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
      return bytes
    }
    return new TextEncoder().encode(decodeURIComponent(body))
  } catch { return undefined }
}

export function decodeDataUrlText(
  url: string,
  format?: PreviewFormat,
  csvEncoding?: CsvManualEncoding,
): string | undefined {
  const comma = url.startsWith("data:") ? url.indexOf(",") : -1
  if (comma < 0) return undefined
  const body = url.slice(comma + 1)
  try {
    if (url.slice(5, comma).includes(";base64")) {
      const bytes = decodeDataUrlBytes(url)
      return bytes ? decodePreviewText(bytes, format, csvEncoding) : undefined
    }
    const text = decodeURIComponent(body)
    return text.includes("\0") ? undefined : text
  } catch { return undefined }
}
