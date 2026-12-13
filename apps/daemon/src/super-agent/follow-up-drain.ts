import type { FollowUpProcessorContext } from "./follow-up-context.ts"
import { processSchedulePrivateEvent, reconcileSubscribedScheduleStates } from "./follow-up-schedules.ts"

export interface FollowUpScheduleDrainOptions {
  proc: FollowUpProcessorContext
  /** True once the service is closed or the background consumer is disabled. */
  isHalted: () => boolean
  /** Registers a background job with the owning service so `close()` can await it. */
  track: (job: Promise<void>) => Promise<void>
}

/**
 * Single-flight schedule private-event consumer with coalesced re-drain and bounded
 * exponential retry backoff while events are deferred (e.g. central authorization outage).
 */
export class FollowUpScheduleDrain {
  readonly #opts: FollowUpScheduleDrainOptions
  #drainPromise?: Promise<void>
  #dirty = false
  #retryTimer?: ReturnType<typeof setTimeout>
  #retryDelayMs = 0

  constructor(opts: FollowUpScheduleDrainOptions) {
    this.#opts = opts
  }

  clearRetry(): void {
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer)
      this.#retryTimer = undefined
    }
  }

  /** Clears any pending retry timer and resets the backoff delay. */
  resetBackoff(): void {
    this.clearRetry()
    this.#retryDelayMs = 0
  }

  trigger(): void {
    if (this.#opts.isHalted()) return
    if (this.#drainPromise) { this.#dirty = true; return }
    this.#opts.track(this.drain())
  }

  /**
   * Two-store commit consumer:
   * 1. Reads unacknowledged private events from ScheduledTasks.
   * 2. Commits run records, source updates, and main-chat deliveries into SQLite.
   * 3. ONLY acknowledges events in ScheduledTasks after SQLite commits succeed.
   */
  async drain(): Promise<void> {
    if (this.#opts.isHalted()) return
    if (this.#drainPromise) {
      this.#dirty = true
      await this.#drainPromise
      return
    }
    const run = this.#loop()
    this.#drainPromise = run
    try { await run } finally {
      if (this.#drainPromise === run) this.#drainPromise = undefined
    }
  }

  #scheduleRetry(): void {
    if (this.#opts.isHalted() || this.#retryTimer) return
    const deps = this.#opts.proc.deps
    const base = Math.max(20, deps.retryBaseMs ?? 2_000)
    const max = Math.max(base, deps.retryMaxMs ?? 60_000)
    const delay = this.#retryDelayMs > 0 ? Math.min(this.#retryDelayMs * 2, max) : base
    this.#retryDelayMs = delay
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined
      this.trigger()
    }, delay)
    this.#retryTimer.unref()
  }

  async #loop(): Promise<void> {
    const { proc, isHalted } = this.#opts
    let deferredAny = false
    do {
      this.#dirty = false
      const events = proc.deps.schedules?.pendingPrivateEvents() ?? []
      if (!events.length) break
      const ackable: string[] = []
      let passDeferred = false
      for (const event of events) {
        if (isHalted()) break
        try {
          const outcome = await processSchedulePrivateEvent(proc, event)
          if (outcome.ack) ackable.push(event.id)
          else passDeferred = true
        } catch (error) {
          passDeferred = true
          console.error("Failed to consume schedule private event:", event.id, error instanceof Error ? error.message : String(error))
        }
      }
      if (ackable.length && proc.deps.schedules) {
        await proc.deps.schedules.ackPrivateEvents(ackable)
      }
      if (passDeferred) {
        deferredAny = true
        // Stop tight-looping during transient outage; bounded backoff timer or reconnect wakeup will retry.
        break
      }
    } while (this.#dirty && !isHalted())
    if (!deferredAny) {
      const reconciledDeferred = await reconcileSubscribedScheduleStates(proc, isHalted)
      if (reconciledDeferred) deferredAny = true
    }
    if (deferredAny) {
      this.#scheduleRetry()
    } else {
      this.resetBackoff()
    }
  }
}
