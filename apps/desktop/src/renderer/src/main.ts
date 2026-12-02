import { configureClient } from "@deskfleet/client/platform"
import { centralBridgeClient } from "@deskfleet/client/central-bridge"
import { setGoogleTagTransport } from "@deskfleet/client/google-tag"
import { captureCentralRequestError, initializeErrorReporting } from "@deskfleet/components/services/error-reporting.ts"
import { filesBridgeClient } from "../../shared/files-bridge.ts"
import { desktopInterfaceTextScaleHandler } from "../../shared/interface-text-scale.ts"
import "virtual:uno.css"

const bridge = window.deskfleet.centralBridge
const setInterfaceTextScale = desktopInterfaceTextScaleHandler(window.deskfleet.platform)
setGoogleTagTransport(message => { void window.deskfleet.googleTag.send(message).catch(() => {}) })
initializeErrorReporting("desktop", await bridge?.context().catch(() => undefined))
configureClient({
  ...window.deskfleet,
  ...(setInterfaceTextScale ? { setInterfaceTextScale } : {}),
  files: window.deskfleet.files ? filesBridgeClient(window.deskfleet.files) : undefined,
  ...(bridge ? { central: centralBridgeClient(bridge, captureCentralRequestError) } : {}),
})
const { mountDeskfleet } = await import("@deskfleet/components")
await mountDeskfleet()
