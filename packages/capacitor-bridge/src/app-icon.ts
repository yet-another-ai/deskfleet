import type { AppIconApi, AppIconState, AppIconVariant } from "@deskfleet/client/app-icon"

export interface AppIconBridgePlugin {
  getAppIcon(): Promise<AppIconState>
  setAppIcon(options: { icon: AppIconVariant }): Promise<AppIconState>
}

function normalizeVariant(value: unknown): AppIconVariant {
  return value === "christmas" ? "christmas" : "default"
}

function normalizeState(state: Partial<AppIconState> | null | undefined): AppIconState {
  return {
    supported: Boolean(state?.supported),
    current: normalizeVariant(state?.current),
    mayRestart: Boolean(state?.mayRestart),
  }
}

export function createCapacitorAppIconApi(plugin: AppIconBridgePlugin): AppIconApi {
  return {
    async get() {
      return normalizeState(await plugin.getAppIcon())
    },
    async set(icon) {
      return normalizeState(await plugin.setAppIcon({ icon }))
    },
  }
}
