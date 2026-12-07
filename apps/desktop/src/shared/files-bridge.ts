import type { FileAttachmentUploadRequest, FileAttachmentUploadResult, FileReadResourceProgress, FilesApi } from "@deskfleet/client/files"

/** AbortSignal and DataTransfer stay in the renderer; only data, IDs, and callbacks cross contextBridge. */
export interface FilesBridge extends Omit<FilesApi, "uploadAttachment" | "enqueueDropped"> {
  pathForFile(file: File): string
  uploadAttachment(request: FileAttachmentUploadRequest, requestId: string, onProgress?: (progress: FileReadResourceProgress) => void): Promise<FileAttachmentUploadResult>
  abortAttachmentUpload(requestId: string): Promise<void>
}

export function filesBridgeClient(bridge: FilesBridge): FilesApi {
  const { abortAttachmentUpload, pathForFile, ...api } = bridge
  return {
    ...api,
    async enqueueDropped(dataTransfer, destination) {
      const paths = Array.from(dataTransfer.files, file => pathForFile(file as File)).filter(Boolean)
      const ids: string[] = []
      for (const path of paths) {
        ids.push(await bridge.enqueue({ source: { target: { kind: "local" }, path }, destination }))
      }
      return ids
    },
    async uploadAttachment(request, options) {
      const signal = options?.signal
      signal?.throwIfAborted()
      const requestId = crypto.randomUUID()
      const onAbort = () => { void abortAttachmentUpload(requestId).catch(() => {}) }
      signal?.addEventListener("abort", onAbort, { once: true })
      try {
        return await bridge.uploadAttachment(request, requestId, options?.onProgress)
      } finally {
        signal?.removeEventListener("abort", onAbort)
      }
    },
  }
}
