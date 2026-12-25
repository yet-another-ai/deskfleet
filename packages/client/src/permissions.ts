import type { BrowserNotificationPermission } from "./browser-notifications.ts"
import type { HostApi } from "./desktop-api.ts"

export const DEVICE_PERMISSION_KINDS = [
  "notifications",
  "microphone",
  "speechRecognition",
  "localNetwork",
  "screenCapture",
] as const

export type DevicePermissionKind = typeof DEVICE_PERMISSION_KINDS[number]

export type DevicePermissionStatus =
  | "checking"
  | "default"
  | "granted"
  | "denied"
  | "requesting"
  | "attempted"
  | "unavailable"
  | "not-required"
  | "unsupported"
  | "error"

export interface DevicePermissionState {
  status: DevicePermissionStatus
  /** True when the host can open the OS settings screen for this permission. */
  canOpenSettings?: boolean
  error?: string
}

export interface DevicePermissionsApi {
  /** Returns the device permission kinds supported on this host. */
  supported(): readonly DevicePermissionKind[]
  /** Silent status check without prompting the user. */
  check(kind: DevicePermissionKind): Promise<DevicePermissionState>
  /** Explicit user-initiated permission request. */
  request(kind: DevicePermissionKind): Promise<DevicePermissionState>
  /** Opens the relevant OS settings pane or app settings screen. */
  openSettings?(kind: DevicePermissionKind): Promise<void>
}

export interface PermissionsAvailabilityOptions {
  devicePermissions?: DevicePermissionsApi
  mobilePushEnabled?: boolean
}

/**
 * True when the host exposes a real OS notification permission surface via `settings`
 * (macOS Desktop UNUserNotificationCenter, or native mobile push notifications).
 * Windows and Linux desktop have no upfront OS notification permission prompt.
 */
export function supportsNotificationPermissionSetting(
  host: Pick<HostApi, "platform" | "mobile" | "settings">,
  options: Pick<PermissionsAvailabilityOptions, "mobilePushEnabled"> = {},
): boolean {
  if (!host.settings.getNotificationPermission) return false
  if (host.platform === "darwin") return true
  if (host.mobile) return options.mobilePushEnabled ?? true
  return false
}

/**
 * Resolves the ordered list of device permission kinds applicable to the current host,
 * excluding any permission kinds already owned by desktop onboarding/local-agent steps.
 */
export function devicePermissionKinds(
  host: Pick<HostApi, "platform" | "mobile" | "settings">,
  options: PermissionsAvailabilityOptions & {
    exclude?: readonly string[]
  } = {},
): readonly DevicePermissionKind[] {
  const excluded = new Set(options.exclude ?? [])
  const kinds: DevicePermissionKind[] = []
  const add = (kind: DevicePermissionKind) => {
    if (!excluded.has(kind) && !kinds.includes(kind)) kinds.push(kind)
  }
  for (const kind of options.devicePermissions?.supported() ?? []) {
    if (DEVICE_PERMISSION_KINDS.includes(kind)) add(kind)
  }
  if (supportsNotificationPermissionSetting(host, options)) {
    add("notifications")
  }
  return kinds
}

/** Single source of truth for whether Settings should expose the Permissions page. */
export function hasPermissionsSettings(
  host: Pick<HostApi, "platform" | "mobile" | "onboarding" | "windowsDesktopService" | "settings">,
  options: PermissionsAvailabilityOptions = {},
): boolean {
  const hasDesktopHostPermissions =
    host.platform !== "web"
    && (Boolean(host.onboarding) || (host.platform === "win32" && Boolean(host.windowsDesktopService)))
  if (hasDesktopHostPermissions) return true
  return devicePermissionKinds(host, options).length > 0
}

export function devicePermissionFromNotification(
  permission: BrowserNotificationPermission,
  canOpenSettings: boolean,
): DevicePermissionState {
  return {
    status: permission,
    ...(canOpenSettings ? { canOpenSettings: true } : {}),
  }
}

/** Device permission kinds natively managed by the Electron desktop host. */
export function desktopDevicePermissionKinds(
  platform: HostApi["platform"],
): readonly DevicePermissionKind[] {
  if (platform === "darwin") return ["microphone", "speechRecognition", "screenCapture"]
  if (platform === "win32") return ["microphone"]
  return []
}
