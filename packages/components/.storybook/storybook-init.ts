import { createClientContainer } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import { configureDefaultUiShell, createUiShellContainer } from "../src/core/container.ts"

const api = {
  platform: "darwin" as const,
  locale: "en-US" as const,
  target: { id: "machine-1", local: true },
}
const clientContainer = createClientContainer({ api, plugins: [] })
await clientContainer.start()
configureClient(api, clientContainer)
const uiShell = createUiShellContainer({ parent: clientContainer.container })
await uiShell.start()
configureDefaultUiShell(uiShell)
