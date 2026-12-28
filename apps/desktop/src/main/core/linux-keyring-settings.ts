import type { LinuxKeyringState } from "@deskfleet/client/settings"
import type { DesktopPreferencesStore } from "./preferences-store.ts"

export const VALID_LINUX_PASSWORD_STORES = [
  "basic",
  "gnome-libsecret",
  "kwallet",
  "kwallet5",
  "kwallet6",
  "detect",
] as const

export type LinuxPasswordStore = (typeof VALID_LINUX_PASSWORD_STORES)[number]

export interface CommandLineLike {
  hasSwitch(name: string): boolean
  getSwitchValue(name: string): string
  appendSwitch(name: string, value?: string): void
}

export interface LinuxPasswordStoreOptions {
  platform: NodeJS.Platform
  preferences: DesktopPreferencesStore
  commandLine: CommandLineLike
  env?: NodeJS.ProcessEnv
  warn?: (message: string, error?: unknown) => void
}

export interface LinuxPasswordStoreResult {
  appliedUseSystemKeyring: boolean
  overriddenExternally: boolean
}

function isLinuxPasswordStore(value: string): value is LinuxPasswordStore {
  return (VALID_LINUX_PASSWORD_STORES as readonly string[]).includes(value)
}

/**
 * Configures Electron's `--password-store` switch on Linux before `app.whenReady()`.
 *
 * Precedence:
 * 1. Explicit `--password-store` CLI flag
 * 2. `DESKFLEET_PASSWORD_STORE` environment variable
 * 3. Persisted `linuxKeyring.useSystemKeyring` preference (`false` -> `basic`,
 *    read from `preferences.json` with fallback to legacy `linux-keyring.json`)
 */
export function configureLinuxPasswordStore(options: LinuxPasswordStoreOptions): LinuxPasswordStoreResult {
  if (options.platform !== "linux") return { appliedUseSystemKeyring: true, overriddenExternally: false }
  const warn = options.warn ?? ((message, error) => console.warn(message, error))

  if (options.commandLine.hasSwitch("password-store")) {
    const value = options.commandLine.getSwitchValue("password-store").trim().toLowerCase()
    return { appliedUseSystemKeyring: value !== "basic", overriddenExternally: true }
  }

  const envValue = options.env?.DESKFLEET_PASSWORD_STORE?.trim().toLowerCase()
  if (envValue) {
    if (isLinuxPasswordStore(envValue)) {
      options.commandLine.appendSwitch("password-store", envValue)
      return { appliedUseSystemKeyring: envValue !== "basic", overriddenExternally: true }
    }
    warn(`Ignoring unsupported DESKFLEET_PASSWORD_STORE value: ${envValue}`)
  }

  try {
    if (!options.preferences.get("linuxKeyring").useSystemKeyring) {
      options.commandLine.appendSwitch("password-store", "basic")
      return { appliedUseSystemKeyring: false, overriddenExternally: false }
    }
  } catch (error) {
    warn("Could not read Linux keyring preference; keeping system keyring", error)
  }
  return { appliedUseSystemKeyring: true, overriddenExternally: false }
}

/** Owns the Linux opt-out preference for system keyring unlock prompts. */
export class LinuxKeyringSettingsController {
  readonly #preferences: DesktopPreferencesStore
  readonly #appliedUseSystemKeyring: boolean
  readonly #overriddenExternally: boolean
  #useSystemKeyring: boolean | undefined

  constructor(preferences: DesktopPreferencesStore, appliedUseSystemKeyring: boolean, overriddenExternally = false) {
    this.#preferences = preferences
    this.#appliedUseSystemKeyring = appliedUseSystemKeyring
    this.#overriddenExternally = overriddenExternally
  }

  get(): LinuxKeyringState {
    if (this.#overriddenExternally) {
      return {
        useSystemKeyring: this.#appliedUseSystemKeyring,
        restartRequired: false,
        overriddenExternally: true,
      }
    }
    this.#useSystemKeyring ??= this.#preferences.get("linuxKeyring").useSystemKeyring
    return this.#state(this.#useSystemKeyring)
  }

  setUseSystemKeyring(useSystemKeyring: boolean): LinuxKeyringState {
    if (this.#overriddenExternally) {
      throw new Error("Linux keyring setting is controlled by --password-store or DESKFLEET_PASSWORD_STORE")
    }
    this.#preferences.set("linuxKeyring", { useSystemKeyring })
    this.#useSystemKeyring = useSystemKeyring
    return this.#state(useSystemKeyring)
  }

  #state(useSystemKeyring: boolean): LinuxKeyringState {
    return {
      useSystemKeyring,
      restartRequired: useSystemKeyring !== this.#appliedUseSystemKeyring,
      overriddenExternally: false,
    }
  }
}
