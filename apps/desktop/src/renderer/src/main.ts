import { createClientContainer } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import { setGoogleTagTransport } from "@deskfleet/client/google-tag"
import { captureCentralRequestError, initializeErrorReporting } from "@deskfleet/components/services/error-reporting.ts"
import { desktopInterfaceTextScaleHandler } from "../../shared/interface-text-scale.ts"
import { createDesktopRendererClient } from "./desktop-api.ts"
import "virtual:uno.css"

const client = createDesktopRendererClient(window.__deskfleetIpc, captureCentralRequestError)
const setInterfaceTextScale = desktopInterfaceTextScaleHandler(window.__deskfleetIpc.platform)
const local = !client.api.central && window.__deskfleetIpc.localMachine
const api = {
  ...client.api,
  ...(local && { ...local, agent: { ...local.agent } }),
  ...(setInterfaceTextScale && { setInterfaceTextScale }),
}
window.deskfleet = api
setGoogleTagTransport(message => { void client.sendGoogleTag(message).catch(() => {}) })
initializeErrorReporting("desktop", await client.errorReportingContext())
const clientContainer = createClientContainer({ api, eventaContext: client.mainEventaContext })
await clientContainer.start()
configureClient(api, clientContainer)
const { mountDeskfleet } = await import("@deskfleet/components")
await mountDeskfleet()
