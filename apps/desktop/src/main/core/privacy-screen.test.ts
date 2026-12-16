import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Rectangle } from "electron"
import { afterEach, expect, test, vi } from "vitest"

vi.mock("electron", () => ({ BrowserWindow: class {}, screen: {} }))

import {
  PRIVACY_SCREEN_WINDOW_TITLE,
  PrivacyScreenController,
  privacyScreenDocument,
  type PrivacyScreenDisplay,
  type PrivacyScreenHost,
  type PrivacyScreenWindow,
} from "./privacy-screen.ts"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(path => rm(path, { recursive: true, force: true }))) })

class FakeWindow implements PrivacyScreenWindow {
  bounds: Rectangle
  destroyed = false
  shows = 0
  readonly closed = new Set<() => void>()

  constructor(display: PrivacyScreenDisplay) {
    this.bounds = { x: display.x, y: display.y, width: display.width, height: display.height }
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
  const host: PrivacyScreenHost = {
    displays: () => displays.map(display => ({ ...display })),
    createWindow(display) {
      const window = new FakeWindow(display)
      windows.set(display.id, window)
      created.push(window)
      return window
    },
    onDisplaysChanged(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
  return {
    host, created, windows,
    listeners,
    setDisplays(next: PrivacyScreenDisplay[]) { displays = next; for (const listener of listeners) listener() },
  }
}

async function controllerFixture() {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-privacy-screen-"))
  directories.push(directory)
  const path = join(directory, "preferences", "privacy-screen.json")
  const f = fixture()
  return { ...f, path, controller: new PrivacyScreenController(path, f.host) }
}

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
  expect(JSON.parse(await readFile(f.path, "utf8"))).toEqual({ enabled: true })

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
  expect(f.controller.get()).toEqual({ enabled: true })
  f.controller.close()
})

test("restores the saved preference and releases overlays on close without rewriting it", async () => {
  const f = await controllerFixture()
  await mkdir(join(f.path, ".."), { recursive: true })
  await writeFile(f.path, JSON.stringify({ enabled: true }))
  const controller = new PrivacyScreenController(f.path, f.host)
  expect(controller.get()).toEqual({ enabled: true })
  controller.setRemoteDesktopActive(true)
  expect(f.created).toHaveLength(2)
  controller.close()
  expect([...f.windows.values()].every(window => window.destroyed)).toBe(true)
  expect(JSON.parse(await readFile(f.path, "utf8"))).toEqual({ enabled: true })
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
  await writeFile(f.path, '{"enabled":"true"}')
  expect(() => f.controller.get()).toThrow("Invalid privacy screen settings")
  expect(f.created).toEqual([])
})

test("the cover document is local-only and uses the native exclusion title", () => {
  const document = privacyScreenDocument()
  expect(document).toContain(`<title>${PRIVACY_SCREEN_WINDOW_TITLE}</title>`)
  expect(document).toContain("default-src 'none'")
  expect(document).toContain("Remote desktop in progress")
  expect(document).not.toContain("<script")
})
