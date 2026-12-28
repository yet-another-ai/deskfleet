import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Rectangle } from "electron"
import { afterEach, expect, test, vi } from "vitest"

vi.mock("electron", () => ({
  BrowserWindow: class {},
  globalShortcut: { register: vi.fn(), unregister: vi.fn() },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
  screen: {},
}))

import {
  PRIVACY_SCREEN_WINDOW_TITLE,
  PrivacyScreenController,
  privacyScreenDocument,
  privacyScreenSupported,
  type PrivacyScreenDisplay,
  type PrivacyScreenHost,
  type PrivacyScreenWindow,
} from "./privacy-screen.ts"
import { DesktopPreferencesStore } from "./preferences-store.ts"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

class FakeWindow implements PrivacyScreenWindow {
  bounds: Rectangle
  page: string
  destroyed = false
  shows = 0
  readonly closed = new Set<() => void>()

  constructor(display: PrivacyScreenDisplay, page: string) {
    this.bounds = { x: display.x, y: display.y, width: display.width, height: display.height }
    this.page = page
  }

  isDestroyed() { return this.destroyed }
  setBounds(bounds: Rectangle) { this.bounds = { ...bounds } }
  showInactive() { this.shows += 1 }
  destroy() {
    if (this.destroyed) return
    this.destroyed = true
    for (const listener of this.closed) listener()
  }
  onClosed(listener: () => void) { this.closed.add(listener) }
}

function fixture() {
  let displays: PrivacyScreenDisplay[] = [
    { id: 1, x: 0, y: 0, width: 1280, height: 720 },
    { id: 2, x: 1280, y: 0, width: 1920, height: 1080 },
  ]
  const windows = new Map<number, FakeWindow>()
  const listeners = new Set<() => void>()
  const created: FakeWindow[] = []
  const unregisterShortcut = vi.fn()
  const unregisterLock = vi.fn()
  let shortcutListener: (() => void) | undefined
  let lockListener: ((locked: boolean) => void) | undefined
  const registerEmergencyShortcut = vi.fn((listener: () => void) => {
    shortcutListener = listener
    return unregisterShortcut
  })
  const lockScreen = vi.fn(async () => {})
  const onScreenLockChanged = vi.fn((listener: (locked: boolean) => void) => {
    lockListener = listener
    return unregisterLock
  })
  const host: PrivacyScreenHost = {
    emergencyShortcutLabel: "Ctrl+Alt+Shift+Esc",
    displays: () => displays.map(display => ({ ...display })),
    createWindow(display, page) {
      const window = new FakeWindow(display, page)
      windows.set(display.id, window)
      created.push(window)
      return window
    },
    onDisplaysChanged(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    registerEmergencyShortcut,
    lockScreen,
    onScreenLockChanged,
  }
  return {
    host, created, windows,
    listeners,
    registerEmergencyShortcut, unregisterShortcut, lockScreen, onScreenLockChanged, unregisterLock,
    triggerShortcut: () => shortcutListener?.(),
    setScreenLocked: (locked: boolean) => lockListener?.(locked),
    setDisplays(next: PrivacyScreenDisplay[]) { displays = next; for (const listener of listeners) listener() },
  }
}

async function controllerFixture(platform: NodeJS.Platform = "darwin") {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-privacy-screen-"))
  directories.push(directory)
  const preferences = new DesktopPreferencesStore(join(directory, "preferences"))
  const f = fixture()
  return { ...f, path: preferences.path, preferences, controller: new PrivacyScreenController(preferences, f.host, platform) }
}

test.each(["darwin", "win32"] as const)("privacy screen is supported on %s", platform => {
  expect(privacyScreenSupported(platform)).toBe(true)
})

test("privacy screen is unsupported on Linux until capture can exclude covers", () => {
  expect(privacyScreenSupported("linux")).toBe(false)
})

test("Linux never creates cover windows even when enabled with an active viewer", async () => {
  const f = await controllerFixture("linux")
  expect(f.controller.setEnabled(true)).toEqual({ enabled: true })
  f.controller.setRemoteDesktopActive(true)
  expect(f.created).toEqual([])
  expect(f.registerEmergencyShortcut).not.toHaveBeenCalled()
  expect(JSON.parse(await readFile(f.path, "utf8"))).toEqual({ privacyScreen: { enabled: true } })
  f.controller.close()
})

test("defaults off and covers every display only while enabled and a viewer is connected", async () => {
  const f = await controllerFixture()
  expect(f.controller.get()).toEqual({ enabled: false })
  f.controller.setRemoteDesktopActive(true)
  expect(f.created).toEqual([])
  expect(f.controller.setEnabled(true)).toEqual({ enabled: true })
  expect(f.created).toHaveLength(2)
  expect(f.created.map(window => window.bounds)).toEqual([
    { x: 0, y: 0, width: 1280, height: 720 },
    { x: 1280, y: 0, width: 1920, height: 1080 },
  ])
  expect(f.created.every(window => window.shows === 1)).toBe(true)
  expect(f.created.every(window => window.page.includes("DeskFleet is controlling this computer"))).toBe(true)
  expect(f.created.every(window => window.page.includes("Ctrl+Alt+Shift+Esc"))).toBe(true)
  expect(JSON.parse(await readFile(f.path, "utf8"))).toEqual({ privacyScreen: { enabled: true } })
  expect(f.registerEmergencyShortcut).toHaveBeenCalledOnce()

  f.setDisplays([
    { id: 2, x: 0, y: 0, width: 1024, height: 768 },
    { id: 3, x: 1024, y: 0, width: 800, height: 600 },
  ])
  expect(f.windows.get(2)?.bounds).toEqual({ x: 0, y: 0, width: 1024, height: 768 })
  expect(f.windows.get(1)?.isDestroyed()).toBe(true)
  expect(f.windows.get(3)?.isDestroyed()).toBe(false)
  expect(f.listeners.size).toBe(1)

  f.controller.setRemoteDesktopActive(false)
  expect([...f.windows.values()].every(window => window.destroyed)).toBe(true)
  expect(f.listeners.size).toBe(0)
  expect(f.unregisterShortcut).toHaveBeenCalledOnce()
  expect(f.controller.get()).toEqual({ enabled: true })
  f.controller.close()
  expect(f.unregisterLock).toHaveBeenCalledOnce()
})

test("restores the saved preference and releases overlays on close without rewriting it", async () => {
  const f = await controllerFixture()
  await mkdir(join(f.path, ".."), { recursive: true })
  await writeFile(f.path, JSON.stringify({ privacyScreen: { enabled: true } }))
  const controller = new PrivacyScreenController(f.preferences, f.host, "darwin")
  expect(controller.get()).toEqual({ enabled: true })
  controller.setRemoteDesktopActive(true)
  expect(f.created).toHaveLength(2)
  controller.close()
  expect([...f.windows.values()].every(window => window.destroyed)).toBe(true)
  expect(JSON.parse(await readFile(f.path, "utf8"))).toEqual({ privacyScreen: { enabled: true } })
  controller.setRemoteDesktopActive(true)
  expect(f.created).toHaveLength(2)
})

test("a failed save restores the previous overlay and preference state", async () => {
  const f = await controllerFixture()
  f.controller.setRemoteDesktopActive(true)
  f.controller.setEnabled(true)
  expect(f.windows.size).toBe(2)
  await rm(f.path)
  await mkdir(f.path)
  expect(() => f.controller.setEnabled(false)).toThrow()
  expect(f.controller.get()).toEqual({ enabled: true })
  expect(f.windows.size).toBe(2)
  expect([...f.windows.values()].every(window => !window.destroyed)).toBe(true)
  f.controller.close()
  await rm(f.path, { recursive: true })
})

test("invalid persisted preferences are reported without covering displays", async () => {
  const f = await controllerFixture()
  await mkdir(join(f.path, ".."), { recursive: true })
  await writeFile(f.path, JSON.stringify({ privacyScreen: { enabled: "true" } }))
  expect(() => f.controller.get()).toThrow("Invalid privacy screen settings")
  expect(f.created).toEqual([])
})

test("the cover document is local-only, identifies DeskFleet, and shows the emergency shortcut", () => {
  const document = privacyScreenDocument("Ctrl+Alt+Shift+Esc")
  expect(document).toContain(`<title>${PRIVACY_SCREEN_WINDOW_TITLE}</title>`)
  expect(document).toContain("default-src 'none'")
  expect(document).toContain("DeskFleet is controlling this computer")
  expect(document).toContain("DeskFleet")
  expect(document).toContain("Ctrl+Alt+Shift+Esc")
  expect(document).not.toContain("<script")
})

test("the local emergency shortcut stops remote control, locks the screen, and keeps the cover until complete", async () => {
  const f = await controllerFixture()
  let stopResolve!: () => void
  let lockResolve!: () => void
  const stop = vi.fn(() => new Promise<void>(resolve => { stopResolve = resolve }))
  const lock = vi.fn(() => new Promise<void>(resolve => { lockResolve = resolve }))
  f.controller.setRemoteDesktopStopper(stop)
  f.lockScreen.mockImplementation(lock)
  f.controller.setRemoteDesktopActive(true)
  f.controller.setEnabled(true)
  expect(f.registerEmergencyShortcut).toHaveBeenCalledOnce()

  f.triggerShortcut()
  expect(stop).toHaveBeenCalledOnce()
  expect(lock).toHaveBeenCalledOnce()
  expect([...f.windows.values()].every(window => !window.destroyed)).toBe(true)

  stopResolve()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.windows.get(1)?.isDestroyed()).toBe(false)

  lockResolve()
  await vi.waitFor(() => expect([...f.windows.values()].every(window => window.destroyed)).toBe(true))
  expect(f.unregisterShortcut).toHaveBeenCalledOnce()
  f.triggerShortcut()
  expect(stop).toHaveBeenCalledOnce()
})

test("OS screen lock hides covers and the shortcut until the screen unlocks", async () => {
  const f = await controllerFixture()
  f.controller.setRemoteDesktopActive(true)
  f.controller.setEnabled(true)
  expect([...f.windows.values()].filter(window => !window.destroyed)).toHaveLength(2)
  expect(f.registerEmergencyShortcut).toHaveBeenCalledOnce()

  f.setScreenLocked(true)
  expect([...f.windows.values()].every(window => window.destroyed)).toBe(true)
  expect(f.unregisterShortcut).toHaveBeenCalledOnce()

  f.setScreenLocked(false)
  await vi.waitFor(() => expect([...f.windows.values()].filter(window => !window.destroyed)).toHaveLength(2))
  expect(f.registerEmergencyShortcut).toHaveBeenCalledTimes(2)
  f.controller.close()
})
