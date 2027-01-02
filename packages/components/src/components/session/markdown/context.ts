import katex from "katex"
import { LRUCache } from "lru-cache"
import type { ComputedRef, InjectionKey } from "vue"
import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import type { MediaPreviewKind } from "../../../services/preview.ts"

export interface LoadedImage {
  kind?: MediaPreviewKind
  url?: string
  stream?: boolean
  data?: Uint8Array
  mimeType?: string
  canOpen?: boolean
  request?: FileResourceRequest
  error?: string
  refCount: number
}

export interface MarkdownHostApi {
  files: ComputedRef<FilesApi | undefined>
  useImage: (uri: string) => LoadedImage | undefined
  retainImage: (uri: string) => void
  releaseImage: (uri: string) => void
  allocateDiagramId: (indexKey: string) => string
}

export const markdownHostKey: InjectionKey<MarkdownHostApi> = Symbol("deskfleet-markdown-host")

const mathCache = new LRUCache<string, { ok: boolean; html: string }>({
  max: 2000,
  maxSize: 4 * 1024 * 1024,
  sizeCalculation: ({ html }, key) => (key.length + html.length) * 2,
})

export function renderCachedMath(tex: string, displayMode: boolean): { ok: boolean; html: string } {
  const key = `${displayMode ? "B" : "I"}:${tex}`
  const hit = mathCache.get(key)
  if (hit) return hit
  try {
    const html = katex.renderToString(tex, { displayMode, throwOnError: true, strict: "ignore", trust: false })
    const res = { ok: true, html }
    mathCache.set(key, res)
    return res
  } catch {
    return { ok: false, html: "" }
  }
}
