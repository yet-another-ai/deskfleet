import type { HostSettingsPatch, HostSettingsSnapshot } from "@deskfleet/protocol/host-settings"
import { patchHostSettings, readHostSettingsSnapshot } from "@deskfleet/daemon/host-settings"

/** Reads and updates daemon host settings through the unified table-driven store. */
export class HostSettingsController {
  readonly #directory: string
  readonly #defaultWorktreeRoot: string

  constructor(directory: string, defaultWorktreeRoot = directory) {
    this.#directory = directory
    this.#defaultWorktreeRoot = defaultWorktreeRoot
  }

  get(): Promise<HostSettingsSnapshot> {
    return readHostSettingsSnapshot(this.#directory, { defaultWorktreeRoot: this.#defaultWorktreeRoot })
  }

  async patch(patch: HostSettingsPatch): Promise<HostSettingsSnapshot> {
    await patchHostSettings(this.#directory, patch)
    return this.get()
  }
}
