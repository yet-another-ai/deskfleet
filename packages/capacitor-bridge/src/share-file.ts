import type { ApplicationShareFileRequest } from "@deskfleet/client/application"
import { FILE_CHUNK_BYTES } from "@deskfleet/protocol/files"

/** Stages a native share export without holding a full-file Base64 string in JS. */
export interface ShareFileBridgePlugin {
  shareFileBegin(options: { name: string; mimeType?: string }): Promise<{ exportId: string }>
  shareFileAppend(options: { exportId: string; dataBase64: string }): Promise<void>
  shareFilePresent(options: { exportId: string }): Promise<void>
  shareFileAbort(options: { exportId: string }): Promise<void>
}

function encodeChunkBase64(data: Uint8Array): string {
  // Encode one transfer chunk at a time so the bridge never sees a 2.67x full-file string.
  let binary = ""
  for (let offset = 0; offset < data.length; offset += 8192) {
    binary += String.fromCharCode(...data.subarray(offset, offset + 8192))
  }
  return btoa(binary)
}

export function createCapacitorShareFileApi(
  plugin: ShareFileBridgePlugin,
): (file: ApplicationShareFileRequest) => Promise<void> {
  return async file => {
    const { exportId } = await plugin.shareFileBegin({
      name: file.name,
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
    })
    try {
      for (let offset = 0; offset < file.data.length; offset += FILE_CHUNK_BYTES) {
        const chunk = file.data.subarray(offset, offset + FILE_CHUNK_BYTES)
        await plugin.shareFileAppend({ exportId, dataBase64: encodeChunkBase64(chunk) })
      }
      await plugin.shareFilePresent({ exportId })
    } catch (error) {
      try { await plugin.shareFileAbort({ exportId }) } catch { /* best-effort cleanup */ }
      throw error
    }
  }
}
