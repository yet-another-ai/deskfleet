import { createContext } from "@moeru/eventa"
import { beforeEach, expect, test, vi } from "vitest"
import type { CentralApi } from "@deskfleet/client/central"
import type { MainIpcContext } from "./ipc.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("@deskfleet/native", () => ({ scanLocalApplications: vi.fn(async () => []), openLocalApplication: vi.fn() }))
import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { createContainer, provide, start, stop } from "injeca"
import { centralApiSdkKey } from "../sdk/account.ts"
import { invokeLocalApplications } from "./applications.ts"
import { mainIpcCoreKey } from "./keys.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
beforeEach(() => vi.clearAllMocks())

test("local applications IPC delegates scan and validates openWorkspace requests", async () => {
  const ctx = createContext() as unknown as MainIpcContext
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => ctx)
  provide(container, centralApiSdkKey, () => ({} as CentralApi))
  invokeLocalApplications(container)
  await start(container)
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx })
  await expect(api.applications!.scan()).resolves.toEqual([])
  expect(scanLocalApplications).toHaveBeenCalledOnce()
  await expect(api.applications!.openWorkspace(null as never)).rejects.toThrow()
  expect(openLocalApplication).not.toHaveBeenCalled()
  await stop(container)
})
