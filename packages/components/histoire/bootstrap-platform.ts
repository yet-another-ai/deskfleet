import { createClientContainer } from "@deskfleet/client/core/container"
import type { HostApi } from "@deskfleet/client/desktop-api"
import { configureClient } from "@deskfleet/client/platform"

const api = {
  platform: "darwin",
  locale: "en-US",
  target: { id: "machine-1", local: true },
} as unknown as HostApi

export const bootstrapClientContainer = createClientContainer({ api, plugins: [] })
// Configure the platform host synchronously before any component module (e.g. src/i18n/index.ts)
// evaluates and reads getHost().locale at module initialization time.
configureClient(api, bootstrapClientContainer)
export const bootstrapClientReady = bootstrapClientContainer.start()
