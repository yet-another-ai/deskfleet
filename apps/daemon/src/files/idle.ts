/** Drop abandoned transfers that never receive an explicit close/abort. */
export const FILE_TRANSFER_IDLE_MS = 5 * 60 * 1000

export interface FileIdleOptions {
  idleMs?: number
  now?: () => number
  /** Serialize expiry with other file work so idle cleanup cannot race in-flight I/O. */
  enqueue?: (work: () => Promise<void>) => void
}
