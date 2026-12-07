import { ipcRenderer, webUtils } from "electron"
import { FILES_CHANGED_EVENT, FILES_IPC_CHANNEL, FILES_RESOURCE_PROGRESS_EVENT, type FileReadResourceProgress, type FilesApi, type FileTransfer } from "@deskfleet/client/files"
import type { FilesBridge } from "../shared/files-bridge.ts"

/** Calls and transfer snapshots cross the sandbox; disk and RTC handles stay in main. */
export function filesApi(): FilesBridge {
  const invoke = <T>(method: string, ...args: unknown[]): Promise<T> => ipcRenderer.invoke(FILES_IPC_CHANNEL, method, args) as Promise<T>
  let nextReadId = 0
  return {
    list: (target, path) => invoke("list", target, path),
    chooseLocalDirectory: () => invoke("chooseLocalDirectory"),
    pathForFile: file => webUtils.getPathForFile(file),
    enqueue: request => invoke("enqueue", request),
    transfers: () => invoke("transfers"),
    cancel: id => invoke("cancel", id),
    retry: (id, conflict) => invoke("retry", id, conflict),
    resolveResource: request => invoke("resolveResource", request),
    readResource: (request, options) => {
      if (!options?.onProgress) return invoke("readResource", request)
      const requestId = String(++nextReadId)
      const handler = (_event: Electron.IpcRendererEvent, payload: { requestId: string } & FileReadResourceProgress) => {
        if (payload?.requestId === requestId) options.onProgress?.({ transferredBytes: payload.transferredBytes, totalBytes: payload.totalBytes })
      }
      ipcRenderer.on(FILES_RESOURCE_PROGRESS_EVENT, handler)
      return invoke<Awaited<ReturnType<FilesApi["readResource"]>>>("readResource", request, requestId).finally(() => {
        ipcRenderer.removeListener(FILES_RESOURCE_PROGRESS_EVENT, handler)
      })
    },
    saveResource: request => invoke("saveResource", request),
    openResource: request => invoke("openResource", request),
    revealResource: request => invoke("revealResource", request),
    uploadAttachment: async (request, requestId, onProgress) => {
      const handler = (_event: Electron.IpcRendererEvent, payload: { requestId: string } & FileReadResourceProgress) => {
        if (payload?.requestId === requestId) onProgress?.({ transferredBytes: payload.transferredBytes, totalBytes: payload.totalBytes })
      }
      if (onProgress) ipcRenderer.on(FILES_RESOURCE_PROGRESS_EVENT, handler)
      try {
        return await invoke<Awaited<ReturnType<FilesBridge["uploadAttachment"]>>>("uploadAttachment", request, requestId)
      } finally {
        if (onProgress) ipcRenderer.removeListener(FILES_RESOURCE_PROGRESS_EVENT, handler)
      }
    },
    abortAttachmentUpload: requestId => invoke("abortAttachmentUpload", requestId),
    onChanged: listener => {
      const handler = (_event: Electron.IpcRendererEvent, transfers: FileTransfer[]) => listener(transfers)
      ipcRenderer.on(FILES_CHANGED_EVENT, handler)
      return () => ipcRenderer.removeListener(FILES_CHANGED_EVENT, handler)
    },
  }
}
