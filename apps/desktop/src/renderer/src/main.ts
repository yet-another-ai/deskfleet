import { createClientContainer } from "@deskfleet/client/core/container"
import { desktopDevicePermissionKinds } from "@deskfleet/client/permissions"
import { configureClient } from "@deskfleet/client/platform"
import {
  builtinClientPlugins,
  createDesktopDevicePermissionsClientPlugin,
  createStaticIncomingShareClientPlugin,
} from "@deskfleet/client/plugins/index"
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
const clientPlugins = [
  ...builtinClientPlugins,
  ...(desktopDevicePermissionKinds(api.platform).length
    ? [createDesktopDevicePermissionsClientPlugin(api.platform)]
    : []),
  ...(client.incomingShare ? [createStaticIncomingShareClientPlugin(client.incomingShare)] : []),
]
const clientContainer = createClientContainer({ api, eventaContext: client.mainEventaContext, plugins: clientPlugins })
await clientContainer.start()
configureClient(api, clientContainer)
const { mountDeskfleet } = await import("@deskfleet/components")
await mountDeskfleet()
