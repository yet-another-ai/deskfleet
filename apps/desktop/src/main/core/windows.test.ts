import { EventEmitter } from "node:events"
import { beforeEach, expect, test, vi } from "vitest"

class FakeWebContents extends EventEmitter {
  setWindowOpenHandler = vi.fn()
  focus = vi.fn()
  mainFrame = {}
}

class FakeBrowserWindow extends EventEmitter {
  static instances: FakeBrowserWindow[] = []
  webContents = new FakeWebContents()
  visible = false
  destroyed = false
  show = vi.fn(() => { this.visible = true })
  hide = vi.fn(() => { this.visible = false })
  focus = vi.fn()
  setIcon = vi.fn()
  loadURL = vi.fn(() => Promise.resolve())
  isDestroyed = vi.fn(() => this.destroyed)
  isVisible = vi.fn(() => this.visible)

  constructor() {
    super()
    FakeBrowserWindow.instances.push(this)
  }
}

const appMock = {
  isPackaged: false,
  getPreferredSystemLanguages: vi.fn(() => ["en-US"]),
  dock: {
    show: vi.fn(() => Promise.resolve()),
    hide: vi.fn(),
  },
}

vi.mock("electron", () => ({
  app: appMock,
  BrowserWindow: FakeBrowserWindow,
  nativeTheme: { themeSource: "system", shouldUseDarkColors: false, on: vi.fn(), off: vi.fn() },
  shell: { openExternal: vi.fn() },
}))

vi.mock("./seasonal-icon.ts", () => ({
  applySeasonalDockIcon: vi.fn(),
  runtimeWindowIconPath: vi.fn(() => "/icons/icon.png"),
}))

vi.mock("./tray.ts", () => ({
  refreshTrayIcon: vi.fn(),
}))

const { createDesktopWindows } = await import("./windows.ts")

beforeEach(() => {
  FakeBrowserWindow.instances = []
  appMock.dock.show.mockClear()
  appMock.dock.hide.mockClear()
})

test("closing or hiding the main window keeps the macOS Dock icon visible", async () => {
  const windows = createDesktopWindows(
    { quitting: false, quit: vi.fn(), restart: vi.fn(), setInstallingUpdate: vi.fn() },
    { mainIpc: { emit: vi.fn() } as never, attachMainRenderer: vi.fn() },
  )

  await windows.showMainWindow()
  const main = FakeBrowserWindow.instances[0]!
  main.emit("ready-to-show")
  expect(main.visible).toBe(true)

  const preventDefault = vi.fn()
  main.emit("close", { preventDefault })

  expect(preventDefault).toHaveBeenCalledOnce()
  expect(main.hide).toHaveBeenCalledOnce()
  expect(appMock.dock.hide).not.toHaveBeenCalled()
})
