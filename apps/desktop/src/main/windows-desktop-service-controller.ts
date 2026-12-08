import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"

export type WindowsDesktopServiceCommand = "status" | "maintenance-update" | "elevate-install" | "elevate-uninstall"
export type WindowsDesktopServiceRunner = (command: WindowsDesktopServiceCommand) => Promise<string>

function optionalBoolean(value: object, key: string): boolean | undefined {
  if (!(key in value)) return undefined
  const field = (value as Record<string, unknown>)[key]
  if (typeof field !== "boolean") throw new Error("Windows desktop service returned an invalid status")
  return field
}

/** Installation state comes from Windows, not a saved UI preference. */
export class WindowsDesktopServiceController {
  #available: boolean
  #run: WindowsDesktopServiceRunner
  #onChanged?: (state: WindowsDesktopServiceState) => void
  #changing = false
  #silentUpdateFailed = false
  #stateEpoch = 0

  constructor(
    available: boolean,
    run: WindowsDesktopServiceRunner,
    onChanged?: (state: WindowsDesktopServiceState) => void,
  ) {
    this.#available = available
    this.#run = run
    this.#onChanged = onChanged
  }

  async get(): Promise<WindowsDesktopServiceState> {
    if (!this.#available) return { available: false, installed: false, running: false }
    const readEpoch = this.#stateEpoch
    const startedWhileChanging = this.#changing
    const state: unknown = JSON.parse(await this.#run("status"))
    if (!state || typeof state !== "object" || !("installed" in state) || typeof state.installed !== "boolean"
      || !("running" in state) || typeof state.running !== "boolean") {
      throw new Error("Windows desktop service returned an invalid status")
    }
    const maintenanceInstalled = optionalBoolean(state, "maintenanceInstalled")
    const updateAvailable = optionalBoolean(state, "updateAvailable")
    const rawSilentUpdateAvailable = optionalBoolean(state, "silentUpdateAvailable")
    if (!startedWhileChanging && !this.#changing && this.#stateEpoch === readEpoch && (!state.installed || !updateAvailable)) {
      this.#silentUpdateFailed = false
    }
    const silentUpdateAvailable = rawSilentUpdateAvailable === undefined
      ? undefined
      : this.#silentUpdateFailed ? false : rawSilentUpdateAvailable
    return {
      available: true,
      installed: state.installed,
      running: state.running,
      ...(maintenanceInstalled !== undefined ? { maintenanceInstalled } : {}),
      ...(updateAvailable !== undefined ? { updateAvailable } : {}),
      ...(silentUpdateAvailable !== undefined ? { silentUpdateAvailable } : {}),
    }
  }

  async setEnabled(enabled: boolean): Promise<WindowsDesktopServiceState> {
    if (!this.#available) throw new Error("Windows desktop service is unavailable in this build")
    if (this.#changing) throw new Error("Windows desktop service setup is already in progress")
    this.#changing = true
    try {
      const current = await this.get()
      if (enabled ? !current.installed || !current.running : current.installed) {
        await this.#run(enabled ? "elevate-install" : "elevate-uninstall")
        this.#silentUpdateFailed = false
        this.#stateEpoch++
      }
      const next = await this.get()
      this.#onChanged?.(next)
      return next
    } finally { this.#changing = false }
  }

  /**
   * Updates an already-installed desktop service. Uses the on-demand
   * `DeskFleetMaintenance` service without UAC when a signed update is
   * available, otherwise requests administrator approval to install or migrate
   * both services while the app stays online.
   */
  async update(): Promise<WindowsDesktopServiceState> {
    if (!this.#available) throw new Error("Windows desktop service is unavailable in this build")
    if (this.#changing) throw new Error("Windows desktop service setup is already in progress")
    this.#changing = true
    try {
      const current = await this.get()
      if (!current.installed) return current
      if (current.silentUpdateAvailable) {
        try {
          await this.#run("maintenance-update")
        } catch {
          // The installed DeskFleetMaintenance binary may predate a key
          // rotation or protocol change, or fail locally. Fall back to online
          // UAC elevation so an explicit Update action refreshes both services.
          this.#silentUpdateFailed = true
          this.#stateEpoch++
          try {
            await this.#run("elevate-install")
          } catch (error) {
            this.#onChanged?.({ ...current, silentUpdateAvailable: false })
            throw error
          }
        }
      } else if (current.updateAvailable || !current.running || !current.maintenanceInstalled) {
        await this.#run("elevate-install")
      }
      this.#silentUpdateFailed = false
      this.#stateEpoch++
      const next = await this.get()
      this.#onChanged?.(next)
      return next
    } finally { this.#changing = false }
  }

  /**
   * Automatically applies signed desktop service updates on app startup through
   * `DeskFleetMaintenance`. Never requests UAC elevation unattended.
   */
  async reconcileOnStartup(): Promise<void> {
    if (!this.#available || this.#changing) return
    const current = await this.get()
    if (!current.installed || !current.silentUpdateAvailable) {
      if (current.installed && current.updateAvailable) this.#onChanged?.(current)
      return
    }
    if (this.#changing) return
    this.#changing = true
    try {
      await this.#run("maintenance-update")
      this.#silentUpdateFailed = false
      this.#stateEpoch++
      this.#onChanged?.({ ...current, updateAvailable: false, silentUpdateAvailable: false })
    } catch (error) {
      this.#silentUpdateFailed = true
      this.#stateEpoch++
      this.#onChanged?.({ ...current, silentUpdateAvailable: false })
      throw error
    } finally { this.#changing = false }
  }
}
