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
  /** Remote previews are bounded; native hosts may allow larger local resources. */
  readResource(request: FileResourceRequest, options?: FileReadResourceOptions): Promise<{ data: Uint8Array; name: string; mimeType: string; canOpen?: boolean }>
  openResource?(request: FileResourceRequest): Promise<void>
  revealResource?(request: FileResourceRequest): Promise<void>
  saveResource(request: FileResourceRequest): Promise<string | null>
  /** Save the displayed bytes locally. Returns the published path, or null on picker cancellation. */
  saveBytes?(name: string, data: Uint8Array): Promise<string | null>
  uploadAttachment?(request: FileAttachmentUploadRequest, options?: FileAttachmentUploadOptions): Promise<FileAttachmentUploadResult>
}
export const FILES_IPC_CHANNEL = "deskfleet:files"
export const FILES_CHANGED_EVENT = "deskfleet:files-changed"
export const FILES_RESOURCE_PROGRESS_EVENT = "deskfleet:files-resource-progress"

