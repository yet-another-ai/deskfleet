/** Drop abandoned transfers that never receive an explicit close/abort. */
export const FILE_TRANSFER_IDLE_MS = 5 * 60 * 1000

export interface FileIdleOptions {
  idleMs?: number
  /** Serialize expiry with other file work so idle cleanup cannot race in-flight I/O. */
  enqueue?: (work: () => Promise<void>) => void
}

export interface FileIdleLease {
  renew(): void
  disarm(): void
}

export function fileIdleLease(options: FileIdleOptions, expire: () => Promise<unknown>): FileIdleLease {
  const { idleMs = FILE_TRANSFER_IDLE_MS, enqueue = work => { void work() } } = options
  let timer: ReturnType<typeof setTimeout> | undefined
  function disarm() {
    clearTimeout(timer)
    timer = undefined
  }
  function renew() {
    disarm()
    const current = setTimeout(() => {
      enqueue(async () => {
        // A request ahead of this callback in the queue may have renewed or closed the lease.
        if (timer === current) await expire().catch(() => {})
      })
    }, idleMs)
    timer = current
    timer.unref()
  }
  renew()
  return { renew, disarm }
}
