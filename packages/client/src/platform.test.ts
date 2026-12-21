import { expect, test, vi } from "vitest"
import type { DeskfleetDesktopApi } from "./desktop-api.ts"
import { createClientContainer } from "./core/container.ts"

const stubApi = {
  platform: "linux",
  locale: "en-US",
} as unknown as DeskfleetDesktopApi

test("getClientContainerHandle throws when no client container has been configured", async () => {
  vi.resetModules()
  const { configureClient, getClientContainerHandle } = await import("./platform.ts")
  expect(() => getClientContainerHandle()).toThrow("The DeskFleet client container has not been configured")

  configureClient(stubApi)
  expect(() => getClientContainerHandle()).toThrow("The DeskFleet client container has not been configured")

  const handle = createClientContainer({ api: stubApi, plugins: [] })
  await handle.start()
  try {
    configureClient(stubApi, handle)
    expect(getClientContainerHandle()).toBe(handle)
    // Swapping the host adapter alone keeps the configured client container handle.
    configureClient({ ...stubApi, platform: "web" })
    expect(getClientContainerHandle()).toBe(handle)
  } finally {
    await handle.dispose()
  }
})
