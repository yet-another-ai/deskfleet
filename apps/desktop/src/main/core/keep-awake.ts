import type { PowerSaveBlocker } from "electron"
import type { KeepAwakeState } from "@deskfleet/client/settings"
import type { DesktopPreferencesStore } from "./preferences-store.ts"

/** Keeps the system and display awake, independently of windows and the local Agent. */
export class KeepAwakeController {
  readonly #preferences: DesktopPreferencesStore
  readonly #powerSaveBlocker: Pick<PowerSaveBlocker, "start" | "stop">
  #blockerId: number | undefined
  #loaded = false

  constructor(preferences: DesktopPreferencesStore, powerSaveBlocker: Pick<PowerSaveBlocker, "start" | "stop">) {
    this.#preferences = preferences
    this.#powerSaveBlocker = powerSaveBlocker
  }

  get(): KeepAwakeState {
    if (!this.#loaded) {
      this.#apply(this.#preferences.get("keepAwake").enabled)
      this.#loaded = true
    }
    return { enabled: this.#blockerId !== undefined }
  }

  setEnabled(enabled: boolean): KeepAwakeState {
    const previous = this.#blockerId !== undefined
    this.#apply(enabled)
    try {
      this.#preferences.set("keepAwake", { enabled })
    } catch (error) {
      this.#apply(previous)
      throw error
    }
    this.#loaded = true
    return { enabled }
  }

  /** Releases the blocker on real app exit without changing the saved preference. */
  close(): void {
    this.#apply(false)
  }

  #apply(enabled: boolean): void {
    if (enabled && this.#blockerId === undefined) {
      // Display sleep prevention also keeps the system awake on every desktop platform.
      this.#blockerId = this.#powerSaveBlocker.start("prevent-display-sleep")
    } else if (!enabled && this.#blockerId !== undefined) {
      this.#powerSaveBlocker.stop(this.#blockerId)
      this.#blockerId = undefined
    }
  }
}
