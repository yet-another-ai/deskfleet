import { EventEmitter } from "node:events"
import { afterEach, expect, test, vi } from "vitest"

const { state } = vi.hoisted(() => ({ state: { tray: null as EventEmitter | null, menu: [] as { click?: (...args: unknown[]) => void }[] } }))
vi.mock("electron", () => ({
  Menu: { buildFromTemplate: (items: { click?: (...args: unknown[]) => void }[]) => (state.menu = items) },
  nativeImage: { createFromPath: () => ({}) },
  Tray: class extends EventEmitter {
    constructor() { super(); state.tray = this }
    setToolTip() {}
    setContextMenu() {}
    destroy() {}
  },
}))
import { createTray, destroyTray } from "./tray.ts"

afterEach(() => { destroyTray(); vi.restoreAllMocks() })

test("tray clicks invoke actions without forwarding Electron arguments", () => {
  vi.spyOn(process, "platform", "get").mockReturnValue("win32")
  const [show, quit] = [vi.fn(), vi.fn()]
  createTray({ show, quit })

  state.menu[0]!.click?.(state.menu[0], undefined, {})
  state.menu[2]!.click?.(state.menu[2], undefined, {})
  state.tray!.emit("click", {}, {}, {})

  expect(show.mock.calls).toEqual([[], []])
  expect(quit).toHaveBeenCalledExactlyOnceWith()
})
