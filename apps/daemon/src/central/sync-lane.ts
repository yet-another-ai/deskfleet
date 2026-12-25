/** A failure delays only this resource. Explicit drains also work under a fake clock. */
export class SyncLane {
  readonly #task: (manual: boolean) => Promise<void>
  readonly #delay: number
  #enabled = false
  #dirty = false
  #immediate = false
  #timer?: ReturnType<typeof setTimeout>
  #running?: Promise<void>

  constructor(task: (manual: boolean) => Promise<void>, delay = 40) {
    this.#task = task
    this.#delay = delay
  }

  enable(): void { this.#enabled = true; this.#schedule() }
  disable(): void { this.#enabled = false; clearTimeout(this.#timer); this.#timer = undefined }
  request(): void { this.#dirty = true; this.#schedule() }
  /** A bounded task yielded with more work already available. */
  continueSoon(): void { this.#immediate = true; this.request() }
  async idle(): Promise<void> { await this.#running?.catch(() => {}) }

  #schedule(delay = this.#immediate ? 0 : this.#delay): void {
    if (!this.#dirty || !this.#enabled || this.#running || this.#timer) return
    this.#timer = setTimeout(() => { void this.flush(false).catch(() => {}) }, delay)
    this.#timer.unref()
  }

  async flush(manual = true): Promise<void> {
    if (this.#running) {
      await this.#running
      if (manual && this.#dirty) await this.flush()
      return
    }
    if (!this.#dirty) return
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#dirty = false
    this.#immediate = false
    let retry = false
    this.#running = this.#task(manual).catch(error => {
      this.#dirty = true
      retry = true
      throw error
    }).finally(() => {
      this.#running = undefined
      this.#schedule(retry ? 5_000 : undefined)
    })
    return this.#running
  }
}
