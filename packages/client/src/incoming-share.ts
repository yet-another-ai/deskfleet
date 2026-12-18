export const INCOMING_SHARE_FILE_CHUNK_BYTES = 127 * 1024

export interface IncomingShareFile {
  id: string
  name: string
  size: number
  mimeType?: string
  /** Local path accepted by the host's local FilesApi target. */
  path: string
}

export interface IncomingShare {
  id: string
  files: IncomingShareFile[]
  createdAt?: string
}

export interface IncomingShareFileChunk {
  /** Base64-encoded bytes. */
  data: string
  bytes: number
}

export interface IncomingShareApi {
  /** Returns and marks the oldest pending share, if any. */
  takePending(): Promise<IncomingShare | undefined>
  readFile(shareId: string, fileId: string): Promise<Uint8Array>
  discard(shareId: string): Promise<void>
  onPending(listener: () => void): () => void
}

export function decodeIncomingShareChunk(data: string): Uint8Array {
  if (typeof data !== "string") throw new Error("Invalid incoming share chunk")
  const bytes = Uint8Array.from(atob(data), character => character.charCodeAt(0))
  if (bytes.byteLength > INCOMING_SHARE_FILE_CHUNK_BYTES) throw new Error("Incoming share chunk is too large")
  return bytes
}

/**
 * Reads a host-owned shared file through bounded base64 chunks. Native
 * bridges and Electron IPC retain whole-file state outside the renderer.
 */
export async function readIncomingShareFile(
  shareId: string,
  fileId: string,
  readChunk: (shareId: string, fileId: string, offset: number, length: number) => Promise<IncomingShareFileChunk>,
): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const chunk = await readChunk(shareId, fileId, total, INCOMING_SHARE_FILE_CHUNK_BYTES)
    if (!Number.isSafeInteger(chunk.bytes) || chunk.bytes < 0 || chunk.bytes > INCOMING_SHARE_FILE_CHUNK_BYTES) {
      throw new Error("Invalid incoming share chunk size")
    }
    const data = decodeIncomingShareChunk(chunk.data)
    if (data.byteLength !== chunk.bytes) throw new Error("Incoming share chunk size does not match its data")
    if (chunk.bytes > 0) {
      chunks.push(data)
      total += chunk.bytes
    }
    if (chunk.bytes < INCOMING_SHARE_FILE_CHUNK_BYTES) break
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

export function isIncomingShareUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.protocol === "ai.yetanother.deskfleet:" && parsed.host === "share" && !parsed.username && !parsed.password
  } catch {
    return false
  }
}
