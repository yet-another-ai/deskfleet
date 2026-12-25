import type { DevicePermissionsApi } from "../../permissions.ts"
import {
  devicePermissionsApiKey,
  provideClientStaticApi,
  type PluginDefinition,
} from "../../sdk/index.ts"

export function createStaticDevicePermissionsClientPlugin(api: DevicePermissionsApi): PluginDefinition {
  return provideClientStaticApi("device-permissions", devicePermissionsApiKey, api)
}
