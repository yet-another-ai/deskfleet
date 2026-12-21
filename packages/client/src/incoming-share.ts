export interface IncomingShareFile {
  id: string
  name: string
  size: number
  mimeType?: string
  /** Local path accepted by the host's local FilesApi target (for example `/@shared/<shareId>/<name>`). */
  path: string
}

export interface IncomingShare {
  id: string
  files: IncomingShareFile[]
  createdAt?: string
}

export interface IncomingShareApi {
  /** Returns and removes the oldest pending share, if any. */
  takePending(): Promise<IncomingShare | undefined>
  discard(shareId: string): Promise<void>
  onPending(listener: () => void): () => void
}
