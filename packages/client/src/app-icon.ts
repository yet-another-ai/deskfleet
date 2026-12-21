import type { AppIconVariant } from "./seasonal.ts"

export type { AppIconVariant }

export interface AppIconState {
  supported: boolean
  current: AppIconVariant
  /** True on platforms (such as Android) where changing the launcher icon may briefly refresh or restart the app. */
  mayRestart?: boolean
}

export interface AppIconApi {
  get(): Promise<AppIconState>
  set(icon: AppIconVariant): Promise<AppIconState>
}
