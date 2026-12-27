const retryDelay = 5_000
// Give an ordinary round trip time to finish. A newer version can then
// replace one stuck send, without cancelling every send on a slow link.
const replacementDelay = 500
type Policy = "ordered" | "resumable" | "latest"

/** A failure delays only this resource. Explicit drains also work under a fake clock. */
export class SyncLane {
  readonly #task: (manual: boolean, signal: AbortSignal) => Promise<void>
  readonly #delay: number
  readonly #policy: Policy
  #controller = new AbortController()
  #replacement?: ReturnType<typeof setTimeout>
  #replaced = false
  #enabled = false
  #epoch = 0
  #dirty = false
  #changed = false
  #failures = 0
  #firstRetryAt = 0
  #immediate = false
  #timer?: ReturnType<typeof setTimeout>
  #running?: Promise<void>

  constructor(task: (manual: boolean, signal: AbortSignal) => Promise<void>, delay = 40, policy: Policy = "ordered") {
    this.#task = task
    this.#delay = delay
    this.#policy = policy
  }

  get signal(): AbortSignal { return this.#controller.signal }

  // Only versioned writes or a replay resumed from durable server cursors
  // can release the slot before an old transport has actually settled.
  #retire(): void {
    clearTimeout(this.#replacement)
    this.#replacement = undefined
    if (this.#running) this.#dirty = true
    this.#running = undefined
    this.#controller.abort()
    this.#controller = new AbortController()
  }

  enable(): void { this.#enabled = true; this.#schedule() }
  disable(): void {
    this.#enabled = false
    this.#epoch++
    this.#failures = 0
    this.#replaced = false
    if (this.#policy !== "ordered") this.#retire()
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#firstRetryAt = 0
  }
  request(): void { this.#dirty = true; this.#schedule() }
  /** The current attempt will wake the caller when it succeeds. */
  ensureRunning(): void { if (!this.#running) this.request() }
  /** A new revision may overtake the first retry. Internal wakeups and
   * further failures keep the backoff even if changes keep arriving. */
  changed(): void {
    this.#changed = true
    if (this.#policy === "latest" && this.#enabled && this.#running && !this.#replacement && !this.#replaced) {
      this.#replacement = setTimeout(() => {
        this.#replaced = true
        this.#retire()
        this.#schedule()
      }, replacementDelay)
      this.#replacement.unref()
    }
    if (this.#timer && this.#firstRetryAt > Date.now() + this.#delay) {
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#firstRetryAt = 0
    }
    this.request()
  }
  /** A bounded task yielded with more work already available. */
  continueSoon(): void { this.#immediate = true; this.request() }
  async idle(): Promise<void> { await this.#running?.catch(() => {}) }

  #schedule(delay = this.#immediate ? 0 : this.#delay): void {
    if (!this.#dirty || !this.#enabled || this.#running || this.#timer) return
    this.#timer = setTimeout(() => { void this.flush(false).catch(() => {}) }, delay)
    this.#timer.unref()
  }

  async flush(manual = true): Promise<void> {
    const epoch = this.#epoch
    if (this.#running) {
      await this.#running
      if (manual && this.#dirty && epoch === this.#epoch) await this.flush()
      return
    }
    if (!this.#dirty) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#dirty = false
    this.#changed = false
    this.#firstRetryAt = 0
    this.#immediate = false
    const signal = this.signal
    let retry = false
    this.#running = this.#task(manual, signal).catch(error => {
      if (signal.aborted) return
      this.#dirty = true
      retry = true
      throw error
    }).finally(() => {
      if (signal.aborted) return
      clearTimeout(this.#replacement)
      this.#replacement = undefined
      this.#running = undefined
      // Retain pending work, but a late failure belongs to the old connection.
      if (epoch !== this.#epoch) {
        this.#schedule()
        return
      }
      this.#failures = retry ? this.#failures + 1 : 0
      if (!retry) this.#replaced = false
      const backoff = retry && (!this.#changed || this.#failures > 1)
      if (backoff && this.#failures === 1) this.#firstRetryAt = Date.now() + retryDelay
      this.#schedule(backoff ? retryDelay : undefined)
    })
    return this.#running
  }
}
