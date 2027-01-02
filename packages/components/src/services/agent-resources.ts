import type { ComputedRef, InjectionKey } from "vue"
import type { DeskfleetDesktopApi, HostApi } from "@deskfleet/client/desktop-api"
import { isStreamableMedia, type FileResourceRequest, type FilesApi, type FileTarget } from "@deskfleet/client/files"

export interface AgentResourceContext { target: FileTarget; sessionId: string }
export const agentResourceContextKey: InjectionKey<ComputedRef<AgentResourceContext | undefined>> = Symbol("Agent resource context")

/** The host verifies the resolved file. Inline links may carry a display title in place of its name. */
export function canStreamResource(
  api: FilesApi, request: FileResourceRequest, name?: string, kind?: string,
): api is FilesApi & Required<Pick<FilesApi, "openMedia" | "releaseMedia">> {
  if (request.target.kind !== "machine" || !api.openMedia || !api.releaseMedia) return false
  if (kind === "audio" || kind === "video") return true
  if (name) return isStreamableMedia(name)
  const path = request.uri.split(/[?#]/u, 1)[0]!
  try { return isStreamableMedia(decodeURIComponent(path)) } catch { return isStreamableMedia(path) }
}

export function revealResourceLabel(platform: DeskfleetDesktopApi["platform"], t: (key: string) => string): string {
  return t(platform === "darwin" ? "files.showInFinder" : platform === "win32" ? "files.showInExplorer" : "files.showInFileManager")
}

const mediaExtensions = new Map([
  ["image/svg+xml", "svg"], ["image/vnd.microsoft.icon", "ico"], ["image/x-icon", "ico"],
  ["audio/mpeg", "mp3"], ["audio/mp4", "m4a"], ["video/quicktime", "mov"], ["application/pdf", "pdf"],
])

function downloadName(name: string, mimeType?: string): string {
  // A Markdown title can contain path separators and characters Android providers rewrite.
  const clean = name.trim().replace(/[\\/:*?"<>|\p{Cc}]/gu, "_").replace(/[.\s]+$/u, "") || "download"
  const suffix = clean.match(/\.[^.\s]{1,16}$/u)?.[0]
  const mime = mimeType?.split(";", 1)[0]?.trim().toLowerCase() ?? ""
  const extension = mediaExtensions.get(mime) ?? mime.match(/^(?:image|audio|video)\/([a-z0-9]{1,16})$/u)?.[1]
  const ending = suffix ?? (extension ? "." + extension : "")
  const stem = suffix ? clean.slice(0, -suffix.length) : clean
  // Leave space for a collision suffix without splitting a Unicode character.
  const encoder = new TextEncoder()
  const { read } = encoder.encodeInto(stem, new Uint8Array(240 - encoder.encode(ending).length))
  return stem.slice(0, read) + ending
}

export async function downloadPreview(
  client: HostApi,
  preview: { name: string; data?: Uint8Array; mimeType?: string; url(): string | undefined },
  unavailable: string,
): Promise<void> {
  if (!client.mobile) {
    const href = preview.url()
    if (!href) throw new Error(unavailable)
    const link = document.createElement("a")
    link.href = href
    link.download = preview.name
    link.click()
    return
  }

  // WebView blob URLs belong to the renderer. Only hand network URLs to the OS browser.
  let { data, mimeType } = preview
  if (!data) {
    const href = preview.url()
    if (href && /^https?:\/\//iu.test(href) && client.openExternal) return client.openExternal(href)
    if (!href || !/^(?:blob|data):/iu.test(href)) throw new Error(unavailable)
    const response = await fetch(href)
    if (!response.ok) throw new Error(unavailable)
    mimeType ??= response.headers.get("content-type") ?? undefined
    data = new Uint8Array(await response.arrayBuffer())
  }
  const filename = downloadName(preview.name, mimeType)
  if (client.application?.shareFile) {
    await client.application.shareFile({ name: filename, data, ...(mimeType ? { mimeType } : {}) })
    return
  }
  if (!client.files?.saveBytes) throw new Error(unavailable)
  const path = await client.files.saveBytes(filename, data)
  if (path) client.haptic?.("activate")
}

/** Editor locations are parsed before decoding so encoded separators stay in filenames. */
export function fileResourceLines(uri: string): { start: number; end: number } | undefined {
  const hash = uri.indexOf("#")
  const path = hash < 0 ? uri : uri.slice(0, hash)
  const fragment = hash < 0 ? undefined : uri.slice(hash + 1)
  const positiveInteger = (value: string) => /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value))
  const range = fragment?.match(/^L(\d+)(?:-L(\d+))?$/iu)
  if (range) {
    const end = range[2] ?? range[1]!
    if (!positiveInteger(range[1]!) || !positiveInteger(end) || Number(end) < Number(range[1])) return undefined
    return { start: Number(range[1]), end: Number(end) }
  }
  // A bare drive-relative reference is not a line location.
  if (!path || /^[a-z]:\d+(?::\d+)?$/iu.test(path)) return undefined
  const location = path.match(/:(\d+)(?::(\d+))?$/u)
  if (!location || !positiveInteger(location[1]!) || (location[2] !== undefined && !positiveInteger(location[2]))) return undefined
  return { start: Number(location[1]), end: Number(location[1]) }
}

/** Only filesystem references are delegated to the executing machine. */
export function isFileResource(uri: string): boolean {
  if (!uri || uri.startsWith("#") || uri.startsWith("?") || uri.startsWith("//")) return false
  if (/^[a-z]:[\\/]/iu.test(uri)) return true
  if (/^file:/iu.test(uri)) return true
  // Markdown treats a basename such as main.ts:12 as an unknown URL scheme.
  const reference = uri.split("#", 1)[0]!
  const withoutLine = reference.replace(/:[1-9]\d*(?::[1-9]\d*)?$/u, "")
  if (withoutLine !== reference && /[./\\]/u.test(withoutLine) && !/^[a-z][a-z\d+.-]*:/iu.test(withoutLine)) return true
  return !/^[a-z][a-z\d+.-]*:/iu.test(uri)
}
