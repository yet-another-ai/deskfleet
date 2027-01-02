import type { FileConflict, FileEntry, FileKind, FileListing as DaemonFileListing } from "@deskfleet/protocol/files"
export type { FileConflict, FileEntry } from "@deskfleet/protocol/files"
/** Desktop grants are opaque main-process capabilities; remote wire listings carry none. */
export type FileListing = DaemonFileListing & { grantId?: string }
export type FileTarget = { kind: "local"; grantId?: string } | { kind: "machine"; machineId: string; teamId: string }
export interface FileLocation { target: FileTarget; path: string }
export interface FileTransferRequest { source: FileLocation; destination: FileLocation; conflict?: FileConflict; kind?: FileKind }
export interface FileTransfer {
  id: string; name: string; kind: FileKind; source: FileLocation; destination: FileLocation
  /** Actual published path, including any rename chosen by the receiver. */
  destinationPath?: string
  state: "queued" | "preparing" | "transferring" | "completed" | "failed" | "cancelled" | "conflict"
  transferredBytes: number; totalBytes: number | null; bytesPerSecond: number; error?: string
}
export interface FileResourceRequest { target: FileTarget; sessionId: string; uri: string; basePath?: string }
/** Native hosts may open a resolved resource on this physical machine. */
export interface FileResource extends FileEntry { canOpen?: boolean }
/** A revocable media URL belongs to the document that requested it. */
export interface FileMediaResource { id: string; url: string; name: string; mimeType: string; canOpen?: boolean }
export type FileAttachmentUploadRequest =
  | { target: FileTarget; sessionId?: string; draftId?: string; name: string; data: Uint8Array; source?: never }
  | { target: FileTarget; sessionId?: string; draftId?: string; name: string; source: FileLocation; data?: never }
export interface FileAttachmentUploadResult { path: string; uri: string; name: string; size: number; attachmentGrant?: string }
/** Narrow surface exposed to the separate transfer mini window; it has no filesystem authority of its own. */
export interface TransferMiniApi {
  transfers(): Promise<FileTransfer[]>
  cancel(id: string): Promise<void>
  retry(id: string, conflict?: FileConflict): Promise<void>
  setCollapsed(collapsed: boolean): Promise<void>
  close(): Promise<void>
  onChanged(listener: (transfers: FileTransfer[]) => void): () => void
}

const fileTypes: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  avif: "image/avif", bmp: "image/bmp", ico: "image/vnd.microsoft.icon", svg: "image/svg+xml",
  mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mov: "video/quicktime", ogv: "video/ogg",
  mp3: "audio/mpeg", m4a: "audio/mp4", aac: "audio/aac", flac: "audio/flac", oga: "audio/ogg",
  ogg: "audio/ogg", opus: "audio/ogg", wav: "audio/wav", weba: "audio/webm",
  glb: "model/gltf-binary", gltf: "model/gltf+json", stl: "model/stl", obj: "model/obj", fbx: "model/vnd.fbx", "3mf": "model/3mf",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  html: "text/html", htm: "text/html",
  pdf: "application/pdf", json: "application/json", txt: "text/plain", md: "text/plain", csv: "text/csv", ts: "text/plain", js: "text/plain", rs: "text/plain", py: "text/plain",
}

export function fileMimeType(name: string): string {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase()
  return Object.hasOwn(fileTypes, extension) ? fileTypes[extension]! : "application/octet-stream"
}

export function isStreamableMedia(name: string): boolean {
  const type = fileMimeType(name)
  return type.startsWith("audio/") || type.startsWith("video/")
}

export function filePathToUri(path: string): string {
  const normalized = path.replaceAll("\\", "/")
  if (/^[a-z]:\//iu.test(normalized)) {
    const drive = normalized.slice(0, 2)
    const rest = normalized.slice(3).split("/").map(encodeURIComponent).join("/")
    return `file:///${drive}/${rest}`
  }
  if (normalized.startsWith("//")) {
    const parts = normalized.slice(2).split("/").map(encodeURIComponent).join("/")
    return `file://${parts}`
  }
  const clean = normalized.startsWith("/") ? normalized.slice(1) : normalized
  return `file:///${clean.split("/").map(encodeURIComponent).join("/")}`
}

export interface FileReadResourceProgress { transferredBytes: number; totalBytes: number }
export interface FileReadResourceOptions { onProgress?: (progress: FileReadResourceProgress) => void }
export interface FileAttachmentUploadOptions { onProgress?: (progress: FileReadResourceProgress) => void; signal?: AbortSignal }

export interface DroppedFileLike {
  readonly name: string
  readonly size: number
  readonly lastModified: number
  slice(start?: number, end?: number): { arrayBuffer(): Promise<ArrayBuffer> }
}
export interface DroppedFileItemLike {
  readonly kind: string
  getAsFileSystemHandle?(): Promise<unknown>
  webkitGetAsEntry?(): { readonly isDirectory: boolean } | null
}
export interface DroppedFileTransfer {
  readonly files: ArrayLike<DroppedFileLike>
  readonly items?: ArrayLike<DroppedFileItemLike>
}

export interface FilesApi {
  list(target: FileTarget, path?: string): Promise<FileListing>
  /** Grants a browser directory handle or opens the host's native directory chooser. */
  chooseLocalDirectory(): Promise<FileListing | null>
  enqueue(request: FileTransferRequest): Promise<string>
  enqueueDropped?(dataTransfer: DroppedFileTransfer, destination: FileLocation): Promise<string[]>
  /** Opens the desktop's separate transfer mini window for this document's queue. */
  openTransferMiniWindow?(): Promise<void>
  transfers(): Promise<FileTransfer[]>
  cancel(id: string): Promise<void>
  retry(id: string, conflict?: FileConflict): Promise<void>
  onChanged(listener: (transfers: FileTransfer[]) => void): () => void
  resolveResource(request: FileResourceRequest): Promise<FileResource>
  /** Remote whole-file previews are bounded. Native hosts may allow larger local resources. */
  readResource(request: FileResourceRequest, options?: FileReadResourceOptions): Promise<{ data: Uint8Array; name: string; mimeType: string; canOpen?: boolean }>
  /** Returns null when this host or resource needs the bounded readResource path. */
  openMedia?(request: FileResourceRequest): Promise<FileMediaResource | null>
  releaseMedia?(id: string): Promise<void>
  openResource?(request: FileResourceRequest): Promise<void>
  revealResource?(request: FileResourceRequest): Promise<void>
  saveResource(request: FileResourceRequest): Promise<string | null>
  /** Save the displayed bytes locally. Returns the published path, or null on picker cancellation. */
  saveBytes?(name: string, data: Uint8Array): Promise<string | null>
  uploadAttachment?(request: FileAttachmentUploadRequest, options?: FileAttachmentUploadOptions): Promise<FileAttachmentUploadResult>
}
