import type { PowerSaveBlocker } from "electron"
import type { KeepAwakePatch, KeepAwakeState } from "@deskfleet/client/settings"
import type { DesktopPreferencesStore } from "./preferences-store.ts"

export interface KeepAwakeNativeBridge {
  setKeepAwake(request: { system: boolean; display: boolean }): Promise<{ systemActive: boolean; displayActive: boolean }>
}

type BlockerType = "prevent-app-suspension" | "prevent-display-sleep"

const DEFAULT_STATE: KeepAwakeState = { agent: false, remoteControl: false }

/** Keeps the system and/or display awake, independently of windows and the local Agent. */
export class KeepAwakeController {
  readonly #preferences: DesktopPreferencesStore
  readonly #powerSaveBlocker: Pick<PowerSaveBlocker, "start" | "stop">
  readonly #native: KeepAwakeNativeBridge | undefined
  #state: KeepAwakeState = { ...DEFAULT_STATE }
  #applied: KeepAwakeState = { ...DEFAULT_STATE }
  #blockerId: number | undefined
  #blockerType: BlockerType | undefined
  #loaded = false
  #queue: Promise<void> = Promise.resolve()

  constructor(
    preferences: DesktopPreferencesStore,
    powerSaveBlocker: Pick<PowerSaveBlocker, "start" | "stop">,
    native?: KeepAwakeNativeBridge,
  ) {
    this.#preferences = preferences
    this.#powerSaveBlocker = powerSaveBlocker
    this.#native = native
  }

  get(): Promise<KeepAwakeState> {
    return this.#enqueue(() => this.#get())
  }

  set(patch: KeepAwakePatch): Promise<KeepAwakeState> {
    return this.#enqueue(() => this.#set(patch))
  }

  /** Releases OS assertions on real app exit without changing the saved preference. */
  close(): Promise<void> {
    return this.#enqueue(() => this.#apply(DEFAULT_STATE))
  }

  #enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task)
    this.#queue = run.then(() => {}, () => {})
    return run
  }

  async #get(): Promise<KeepAwakeState> {
    if (!this.#loaded) {
      const next = this.#preferences.get("keepAwake")
      await this.#apply(next)
      this.#state = next
      this.#loaded = true
    }
    return { ...this.#state }
  }

  async #set(patch: KeepAwakePatch): Promise<KeepAwakeState> {
    if (!this.#loaded) {
      try { await this.#get() } catch { /* allow explicit save to replace invalid persisted settings */ }
    }
    const previous = { ...this.#state }
    const next: KeepAwakeState = {
      agent: patch.agent ?? previous.agent,
      remoteControl: patch.remoteControl ?? previous.remoteControl,
    }
    await this.#apply(next)
    try {
      this.#preferences.set("keepAwake", next)
    } catch (error) {
      await this.#apply(previous)
      throw error
    }
    this.#state = next
    this.#loaded = true
    return { ...next }
  }

  async #apply(next: KeepAwakeState): Promise<void> {
    const previous = this.#applied
    const system = next.agent || next.remoteControl
    const display = next.remoteControl
    const previousSystem = previous.agent || previous.remoteControl
    const previousDisplay = previous.remoteControl

    if (system === previousSystem && display === previousDisplay) {
      this.#applied = { ...next }
      return
    }

    let nextBlockerType: BlockerType | undefined

    if (this.#native) {
      const outcome = await this.#native.setKeepAwake({ system, display })
      if (display && !outcome.displayActive) {
        nextBlockerType = "prevent-display-sleep"
      } else if (system && !outcome.systemActive) {
        nextBlockerType = "prevent-app-suspension"
      }
    } else if (display) {
      nextBlockerType = "prevent-display-sleep"
    } else if (system) {
      nextBlockerType = "prevent-app-suspension"
    }

    if (this.#blockerType !== nextBlockerType) {
      const prevBlockerId = this.#blockerId
      const prevBlockerType = this.#blockerType
      if (prevBlockerId !== undefined) {
        this.#powerSaveBlocker.stop(prevBlockerId)
        this.#blockerId = undefined
        this.#blockerType = undefined
      }
      if (nextBlockerType !== undefined) {
        try {
          this.#blockerId = this.#powerSaveBlocker.start(nextBlockerType)
          this.#blockerType = nextBlockerType
        } catch (error) {
          if (this.#native) {
            try {
              await this.#native.setKeepAwake({
                system: previousSystem,
                display: previousDisplay,
              })
            } catch { /* best-effort rollback */ }
          }
          if (prevBlockerType !== undefined) {
            try {
              this.#blockerId = this.#powerSaveBlocker.start(prevBlockerType)
              this.#blockerType = prevBlockerType
            } catch { /* best-effort rollback */ }
          }
          throw error
        }
      }
    }

    this.#applied = { ...next }
  }
}
