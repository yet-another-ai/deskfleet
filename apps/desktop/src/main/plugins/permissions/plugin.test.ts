import { EventEmitter } from "node:events"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { BrowserWindow } from "electron"
import { createContext } from "@moeru/eventa"
import { createClientContainer } from "@deskfleet/client/core/container"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { createDesktopDevicePermissionsClientPlugin } from "@deskfleet/client/plugins/index"
import { devicePermissionsApiKey } from "@deskfleet/client/sdk/permissions"
import { peek } from "injeca"
import { afterEach, expect, test, vi } from "vitest"
import { createDesktopRendererClient } from "../../../renderer/src/desktop-api.ts"
import { BUNDLED_RENDERER_URL } from "../../../shared/renderer-security.ts"
import { createDesktopCoreContainer } from "../../core/containers.ts"
import { createDesktopIpc, type MainIpcContext } from "../../core/ipc.ts"
import type { BackgroundLifecycle } from "../../core/lifecycle.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({
  app: { isPackaged: false, getVersion: () => "0.37.0", getPreferredSystemLanguages: () => ["en-US"] },
  BrowserWindow: {}, desktopCapturer: {}, dialog: {}, globalShortcut: { register: vi.fn(), unregister: vi.fn() }, ipcMain, Menu: {}, MenuItem: {},
  nativeImage: {}, nativeTheme: { themeSource: "system" }, net: {}, Notification: { isSupported: () => false },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() }, powerSaveBlocker: { start: () => 1, stop: () => {} },
  protocol: {}, safeStorage: {}, session: {}, shell: {}, Tray: {}, WebContentsView: {},
}))

afterEach(() => {
  ipcMain.removeAllListeners()
})

import {
  createDevicePermissionsDesktopMainPlugin,
  validateDevicePermissionKind,
  type DesktopDevicePermissionsNative,
} from "./plugin.ts"

const stubLifecycle: BackgroundLifecycle = {
  quitting: false,
  quit() {},
  restart() {},
  setInstallingUpdate() {},
}

function mockNative(overrides: Partial<DesktopDevicePermissionsNative> = {}): DesktopDevicePermissionsNative {
  return {
    checkMicrophoneAccess: vi.fn(async () => "default" as const),
    requestMicrophoneAccess: vi.fn(async () => "granted" as const),
    openMicrophoneSettings: vi.fn(async () => {}),
    checkSpeechRecognitionAccess: vi.fn(async () => "denied" as const),
    requestSpeechRecognitionAccess: vi.fn(async () => "denied" as const),
    openSpeechRecognitionSettings: vi.fn(async () => {}),
    checkScreenCaptureAccess: vi.fn(async () => false),
    requestScreenCaptureAccess: vi.fn(async () => false),
    openScreenCaptureSettings: vi.fn(async () => {}),
    ...overrides,
  }
}

test("validateDevicePermissionKind accepts known kinds and rejects invalid inputs", () => {
  expect(validateDevicePermissionKind("microphone")).toBe("microphone")
  expect(validateDevicePermissionKind("speechRecognition")).toBe("speechRecognition")
  expect(validateDevicePermissionKind("screenCapture")).toBe("screenCapture")
  for (const invalid of ["", "camera", "notifications\0", null, 42, {}]) {
    expect(() => validateDevicePermissionKind(invalid)).toThrow("Invalid device permission kind")
  }
})

test("macOS Stage 1 device-permissions plugin bridges microphone, speech recognition, and screen capture over Eventa", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-perms-macos-"))
  const ipc = createDesktopIpc()
  try {
    const native = mockNative()
    const core = createDesktopCoreContainer({
      lifecycle: stubLifecycle,
      mainIpc: ipc.mainIpc,
      windowIpc: ipc.windowIpc,
      userData,
      platform: "darwin",
      auvPath: "/tmp/auv",
      plugins: [createDevicePermissionsDesktopMainPlugin({ platform: "darwin", native })],
    })
    await core.start()

    const mainFrame = { url: BUNDLED_RENDERER_URL }
    const ee = new EventEmitter()
    const sender = Object.assign(ee, { mainFrame, isDestroyed: () => false, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
    ipc.attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
    const renderer = createDesktopRendererClient(
      {
        platform: "darwin", locale: "en-US", includeCentral: true,
        send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
        on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
      },
      () => {},
    )

    const clientHandle = createClientContainer({
      api: renderer.api,
      eventaContext: renderer.mainEventaContext,
      plugins: [createDesktopDevicePermissionsClientPlugin("darwin")],
    })
    await clientHandle.start()

    const resolved = peek(clientHandle.container, devicePermissionsApiKey)
    expect(resolved.kind).toBe("resolved")
    if (resolved.kind !== "resolved") throw new Error("Expected devicePermissionsApiKey to resolve")

    const perms = resolved.value
    expect(perms.supported()).toEqual(["microphone", "speechRecognition", "screenCapture"])

    await expect(perms.check("microphone")).resolves.toEqual({ status: "default", canOpenSettings: true })
    await expect(perms.request("microphone")).resolves.toEqual({ status: "granted", canOpenSettings: true })
    await perms.openSettings!("microphone")
    expect(native.openMicrophoneSettings).toHaveBeenCalledOnce()

    await expect(perms.check("speechRecognition")).resolves.toEqual({ status: "denied", canOpenSettings: true })
    await expect(perms.request("speechRecognition")).resolves.toEqual({ status: "denied", canOpenSettings: true })
    await perms.openSettings!("speechRecognition")
    expect(native.openSpeechRecognitionSettings).toHaveBeenCalledOnce()

    await expect(perms.check("screenCapture")).resolves.toEqual({ status: "default", canOpenSettings: true })
    await expect(perms.request("screenCapture")).resolves.toEqual({ status: "denied", canOpenSettings: true })
    await perms.openSettings!("screenCapture")
    expect(native.openScreenCaptureSettings).toHaveBeenCalledOnce()

    await expect(perms.check("localNetwork")).resolves.toEqual({ status: "unsupported" })
    await expect(perms.check("camera" as never)).rejects.toThrow("Invalid device permission kind")

    await core.stop()
    await expect(perms.check("microphone")).rejects.toThrow("No handler registered")
    await clientHandle.dispose()
    renderer.dispose()
    await core.dispose()
  } finally {
    ipc.dispose()
    await rm(userData, { recursive: true, force: true })
  }
})

test("Windows device-permissions plugin exposes microphone privacy checks and settings without speech or screen capture", async () => {
  const userData = await mkdtemp(join(tmpdir(), "deskfleet-perms-win-"))
  try {
    const ctx = createContext() as unknown as MainIpcContext
    const native = mockNative({
      checkMicrophoneAccess: vi.fn(async () => "denied" as const),
      requestMicrophoneAccess: vi.fn(async () => "denied" as const),
    })
    const core = createDesktopCoreContainer({
      lifecycle: stubLifecycle,
      mainIpc: ctx,
      windowIpc: ctx,
      userData,
      platform: "win32",
      auvPath: "/tmp/auv",
      plugins: [createDevicePermissionsDesktopMainPlugin({ platform: "win32", native })],
    })
    await core.start()

    const clientHandle = createClientContainer({
      api: { platform: "win32", locale: "en-US" } as unknown as DeskfleetDesktopApi,
      eventaContext: ctx,
      plugins: [createDesktopDevicePermissionsClientPlugin("win32")],
    })
    await clientHandle.start()

    const resolved = peek(clientHandle.container, devicePermissionsApiKey)
    expect(resolved.kind).toBe("resolved")
    if (resolved.kind !== "resolved") throw new Error("Expected devicePermissionsApiKey to resolve")

    const perms = resolved.value
    expect(perms.supported()).toEqual(["microphone"])
    await expect(perms.check("microphone")).resolves.toEqual({ status: "denied", canOpenSettings: true })
    await perms.openSettings!("microphone")
    expect(native.openMicrophoneSettings).toHaveBeenCalledOnce()

    await expect(perms.check("speechRecognition")).resolves.toEqual({ status: "unsupported" })
    await expect(perms.check("screenCapture")).resolves.toEqual({ status: "unsupported" })
    expect(native.checkSpeechRecognitionAccess).not.toHaveBeenCalled()
    expect(native.checkScreenCaptureAccess).not.toHaveBeenCalled()

    await clientHandle.dispose()
    await core.stop()
    await core.dispose()
  } finally {
    await rm(userData, { recursive: true, force: true })
  }
})
