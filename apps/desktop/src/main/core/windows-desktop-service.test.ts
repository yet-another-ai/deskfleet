import { createContext } from "@moeru/eventa"
import { expect, test, vi } from "vitest"
import { windowsDesktopServiceEvents } from "../../shared/ipc-events.ts"
import type { MainIpcContext } from "./ipc.ts"
import type { WindowsDesktopServiceController } from "./windows-desktop-service-controller.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

vi.mock("electron", () => ({ app: {}, ipcMain: {} }))
import { createContainer, provide, start, stop } from "injeca"
import { mainIpcCoreKey } from "./keys.ts"
import { provideWindowsDesktopService, publishWindowsDesktopServiceState } from "./windows-desktop-service.ts"

const bridge = { platform: "win32" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }

test("Windows desktop service IPC exposes only fixed validated operations", async () => {
  const ctx = createContext() as unknown as MainIpcContext
  const state = { available: true, installed: false, running: false }
  const controller = {
    get: vi.fn(async () => state),
    setEnabled: vi.fn(async () => ({ ...state, installed: true, running: true })),
    update: vi.fn(async () => ({ ...state, installed: true, running: true, maintenanceInstalled: true, updateAvailable: false })),
  }
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx)
  provideWindowsDesktopService(container, { controller: controller as unknown as WindowsDesktopServiceController, reconcile: false })
  await start(container)
  const api = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx }).api.windowsDesktopService!

  for (const value of [undefined, "install", "true", {}, 1]) {
    await expect(api.setEnabled(value as never)).rejects.toThrow("boolean")
  }
  expect("execute" in windowsDesktopServiceEvents).toBe(false)
  expect(controller.setEnabled).not.toHaveBeenCalled()

  await expect(api.get()).resolves.toEqual(state)
  await expect(api.setEnabled(true)).resolves.toMatchObject({ installed: true, running: true })
  expect(controller.setEnabled).toHaveBeenCalledExactlyOnceWith(true)
  await expect(api.update!()).resolves.toMatchObject({ maintenanceInstalled: true, updateAvailable: false })
  expect(controller.update).toHaveBeenCalledOnce()

  controller.setEnabled.mockRejectedValueOnce(new Error("Administrator approval was cancelled"))
  await expect(api.setEnabled(false)).rejects.toThrow("Administrator approval was cancelled")

  const seen: unknown[] = []
  const unsubscribe = api.onChanged!(next => seen.push(next))
  const updated = { ...state, installed: true, running: true, updateAvailable: true, silentUpdateAvailable: false }
  publishWindowsDesktopServiceState(updated, ctx)
  await vi.waitFor(() => expect(seen).toEqual([updated]))
  unsubscribe()
  await stop(container)
})
