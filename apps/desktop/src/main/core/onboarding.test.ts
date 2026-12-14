import { beforeEach, expect, test, vi } from "vitest"
import { onboardingEvents } from "../../shared/ipc-events.ts"
import type { OnboardingController } from "./onboarding-controller.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"
import { createTestMainContainer } from "../test/container.ts"

vi.mock("electron", () => ({ ipcMain: {} }))
import { provideOnboarding } from "./onboarding.ts"

const bridge = { platform: "linux" as const, locale: "en-US" as const, includeCentral: true, send() {}, on: () => () => {} }
beforeEach(() => vi.clearAllMocks())

test("welcome IPC validates inputs and exposes only known permission actions", async () => {
  const controller = {
    get: vi.fn(async () => ({ step: "account", permissionSteps: [] })),
    advanceAccount: vi.fn(), setMachineControlEnabled: vi.fn(), permissions: vi.fn(),
    requestPermission: vi.fn(), openLocalNetworkSettings: vi.fn(), advancePermission: vi.fn(),
  }
  const { container, ctx, resolve } = createTestMainContainer()
  const onboarding = provideOnboarding(container, { userData: "", platform: "linux" })
  await onboarding.controller.replace(() => controller as unknown as OnboardingController)
  await resolve({ ipc: onboarding.ipc })
  const api = createDesktopRendererClient(bridge, () => {}, { main: ctx, window: ctx }).api.onboarding!

  await expect(api.get()).resolves.toEqual({ step: "account", permissionSteps: [] })
  await api.advanceAccount()
  expect(controller.advanceAccount).toHaveBeenCalledOnce()
  await api.setMachineControlEnabled(false)
  expect(controller.setMachineControlEnabled).toHaveBeenCalledExactlyOnceWith(false)
  await expect(api.setMachineControlEnabled("false" as never)).rejects.toThrow("must be a boolean")

  for (const permission of ["screenCapture", "localNetwork", "windowsDesktopService", "auv"] as const) {
    await api.requestPermission(permission)
    expect(controller.requestPermission).toHaveBeenLastCalledWith(permission)
  }
  expect(controller.requestPermission).toHaveBeenCalledTimes(4)
  await api.advancePermission("windowsDesktopService")
  expect(controller.advancePermission).toHaveBeenCalledExactlyOnceWith("windowsDesktopService")
  await api.openLocalNetworkSettings()
  expect(controller.openLocalNetworkSettings).toHaveBeenCalledOnce()

  await expect(api.requestPermission("https://example.org/" as never)).rejects.toThrow("Invalid welcome permission")
  expect("saveServer" in onboardingEvents).toBe(false)
  expect("openExternal" in onboardingEvents).toBe(false)
})
