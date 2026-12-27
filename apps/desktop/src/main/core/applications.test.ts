import { beforeEach, expect, test, vi } from "vitest"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { createTestMainContainer } from "../test/container.ts"
import { localAgentCoreKey } from "./keys.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
vi.mock("@deskfleet/native", () => ({ scanLocalApplications: vi.fn(async () => []), openLocalApplication: vi.fn() }))
import { openLocalApplication, scanLocalApplications } from "@deskfleet/native"
import { provideLocalApplications } from "./applications.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: false, send() {}, on: () => () => {} }
beforeEach(() => vi.clearAllMocks())

test("local applications IPC delegates scan and validates openWorkspace requests", async () => {
  const localAgent = { registrations: undefined }
  const { container, ctx, resolve } = createTestMainContainer({
    provide: [[centralApiSdkKey, {}], [localAgentCoreKey, localAgent]],
  })
  await resolve({ ipc: provideLocalApplications(container) })
  const { api } = createDesktopRendererClient(bridge, () => {}, { main: ctx })
  await expect(api.applications!.scan()).resolves.toEqual([])
  expect(scanLocalApplications).toHaveBeenCalledOnce()
  await expect(api.applications!.openWorkspace(null as never)).rejects.toThrow()
  expect(openLocalApplication).not.toHaveBeenCalled()
})
