import { expect, test, vi } from "vitest"
import { createCapacitorAppIconApi, type AppIconBridgePlugin } from "./app-icon.ts"

test("createCapacitorAppIconApi normalizes native icon state and forwards icon selection", async () => {
  const plugin: AppIconBridgePlugin = {
    getAppIcon: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: false }),
    setAppIcon: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: true }),
  }
  const api = createCapacitorAppIconApi(plugin)

  expect(await api.get()).toEqual({ supported: true, current: "default", mayRestart: false })
  expect(await api.set("christmas")).toEqual({ supported: true, current: "christmas", mayRestart: true })
  expect(plugin.setAppIcon).toHaveBeenCalledWith({ icon: "christmas" })
})
