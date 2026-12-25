import { provide } from "injeca"
import type { HostApi } from "../../desktop-api.ts"
import {
  desktopDevicePermissionKinds,
  type DevicePermissionKind,
  type DevicePermissionsApi,
  type DevicePermissionState,
} from "../../permissions.ts"
import {
  defineClientPlugin,
  devicePermissionsApiKey,
  pluginClientEventaKey,
  provideClientStaticApi,
  type PluginDefinition,
} from "../../sdk/index.ts"

export interface DevicePermissionsRpc {
  check(kind: DevicePermissionKind): Promise<DevicePermissionState>
  request(kind: DevicePermissionKind): Promise<DevicePermissionState>
  openSettings(kind: DevicePermissionKind): Promise<void>
}

export function createStaticDevicePermissionsClientPlugin(api: DevicePermissionsApi): PluginDefinition {
  return provideClientStaticApi("device-permissions", devicePermissionsApiKey, api)
}

export function createDesktopDevicePermissionsClientPlugin(
  platform: HostApi["platform"],
): PluginDefinition {
  const supported = desktopDevicePermissionKinds(platform)
  return defineClientPlugin("device-permissions", container => {
    provide(container, devicePermissionsApiKey, {
      visibility: "parent",
      dependsOn: { eventa: pluginClientEventaKey },
      build({ dependsOn }) {
        const rpc = dependsOn.eventa.invokes<DevicePermissionsRpc>([
          "check",
          "request",
          "openSettings",
        ])
        return {
          supported: () => supported,
          check: rpc.check,
          request: rpc.request,
          openSettings: rpc.openSettings,
        }
      },
    })
  })
}
