import { expect, test, vi } from "vitest"
import type { HostApi } from "./desktop-api.ts"
import {
  desktopDevicePermissionKinds,
  devicePermissionFromNotification,
  devicePermissionKinds,
  hasPermissionsSettings,
  supportsNotificationPermissionSetting,
  type DevicePermissionsApi,
} from "./permissions.ts"

function host(overrides: Partial<Pick<HostApi, "platform" | "mobile" | "onboarding" | "windowsDesktopService" | "settings">> = {}) {
  return {
    platform: "web" as const,
    settings: {} as HostApi["settings"],
    ...overrides,
  }
}

function deviceApi(kinds: ReturnType<DevicePermissionsApi["supported"]>): DevicePermissionsApi {
  return {
    supported: () => kinds,
    check: vi.fn(async () => ({ status: "default" as const })),
    request: vi.fn(async () => ({ status: "granted" as const })),
  }
}

test("notification permission surface is enabled only on macOS desktop and gated native mobile", () => {
  const settingsWithNotifications = {
    getNotificationPermission: vi.fn(async () => "default" as const),
  } as unknown as HostApi["settings"]

  expect(supportsNotificationPermissionSetting(host({ platform: "darwin", settings: settingsWithNotifications }))).toBe(true)
  expect(supportsNotificationPermissionSetting(host({ platform: "win32", settings: settingsWithNotifications }))).toBe(false)
  expect(supportsNotificationPermissionSetting(host({ platform: "linux", settings: settingsWithNotifications }))).toBe(false)
  expect(supportsNotificationPermissionSetting(host({ platform: "web", settings: settingsWithNotifications }))).toBe(false)
  expect(supportsNotificationPermissionSetting(host({ platform: "web", mobile: true, settings: settingsWithNotifications }), { mobilePushEnabled: true })).toBe(true)
  expect(supportsNotificationPermissionSetting(host({ platform: "web", mobile: true, settings: settingsWithNotifications }), { mobilePushEnabled: false })).toBe(false)
})

test("devicePermissionKinds deduplicates, respects exclude list, and appends notifications fallback", () => {
  const settingsWithNotifications = {
    getNotificationPermission: vi.fn(async () => "default" as const),
  } as unknown as HostApi["settings"]
  const api = deviceApi(["microphone", "speechRecognition", "screenCapture", "notifications", "microphone"])

  expect(
    devicePermissionKinds(
      host({ platform: "darwin", settings: settingsWithNotifications }),
      { devicePermissions: api, exclude: ["screenCapture", "localNetwork"] },
    ),
  ).toEqual(["microphone", "speechRecognition", "notifications"])

  expect(
    devicePermissionKinds(
      host({ platform: "darwin", settings: settingsWithNotifications }),
      { devicePermissions: deviceApi(["microphone", "screenCapture"]), exclude: ["localNetwork"] },
    ),
  ).toEqual(["microphone", "screenCapture", "notifications"])
})

test("hasPermissionsSettings covers desktop and capable mobile hosts while hiding pure web browsers", () => {
  const settingsWithNotifications = {
    getNotificationPermission: vi.fn(async () => "default" as const),
  } as unknown as HostApi["settings"]

  expect(hasPermissionsSettings(host({ platform: "web", settings: settingsWithNotifications }))).toBe(false)
  expect(hasPermissionsSettings(host({ platform: "web", mobile: true, settings: settingsWithNotifications }), { mobilePushEnabled: false })).toBe(false)
  expect(hasPermissionsSettings(host({ platform: "web", mobile: true, settings: settingsWithNotifications }), { mobilePushEnabled: true })).toBe(true)
  expect(
    hasPermissionsSettings(
      host({ platform: "web", mobile: true }),
      { devicePermissions: deviceApi(["microphone"]), mobilePushEnabled: false },
    ),
  ).toBe(true)
  expect(hasPermissionsSettings(host({ platform: "darwin", onboarding: {} as HostApi["onboarding"] }))).toBe(true)
  expect(hasPermissionsSettings(host({ platform: "win32", windowsDesktopService: {} as HostApi["windowsDesktopService"] }))).toBe(true)
})

test("devicePermissionFromNotification preserves status and optional settings link", () => {
  expect(devicePermissionFromNotification("denied", true)).toEqual({ status: "denied", canOpenSettings: true })
  expect(devicePermissionFromNotification("granted", false)).toEqual({ status: "granted" })
})

test("desktopDevicePermissionKinds matches native desktop capabilities per platform", () => {
  expect(desktopDevicePermissionKinds("darwin")).toEqual(["microphone", "speechRecognition", "screenCapture"])
  expect(desktopDevicePermissionKinds("win32")).toEqual(["microphone"])
  expect(desktopDevicePermissionKinds("linux")).toEqual([])
  expect(desktopDevicePermissionKinds("web")).toEqual([])
})
