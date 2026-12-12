import type { PortForwardRequest, PortsApi } from "@deskfleet/client/ports"
import { PortForwards } from "@deskfleet/client/ports-controller"
import { invoke } from "injeca"
import {
  centralApiSdkKey,
  defineDesktopMainPlugin,
  pluginMainEventaKey,
  type PluginDefinition,
} from "../../sdk/index.ts"
import { openNativePortForward } from "@deskfleet/daemon/ports-peer"

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid port forwarding request")
  return value as Record<string, unknown>
}
export function validatePortForwardIdentifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024 || value.includes("\0")) throw new Error("Invalid port forwarding identifier")
  return value
}
function port(value: unknown, allowZero: boolean): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < (allowZero ? 0 : 1) || value > 65535) throw new Error("Invalid TCP port")
  return value
}
export function validatePortForwardRequest(value: unknown): PortForwardRequest {
  const input = object(value), target = object(input.target)
  if (input.targetHost !== undefined && input.targetHost !== "localhost" && input.targetHost !== "127.0.0.1" && input.targetHost !== "::1") {
    throw new Error("Target must be a loopback host")
  }
  if (input.localHost !== undefined) throw new Error("Local listener always binds 127.0.0.1")
  return {
    target: { teamId: validatePortForwardIdentifier(target.teamId), machineId: validatePortForwardIdentifier(target.machineId) },
    localPort: port(input.localPort === undefined ? 0 : input.localPort, true),
    targetHost: input.targetHost ?? "127.0.0.1",
    targetPort: port(input.targetPort, false),
  }
}

export const portsDesktopMainPlugin: PluginDefinition = defineDesktopMainPlugin("ports", container => {
  invoke(container, {
    dependsOn: { central: centralApiSdkKey, eventa: pluginMainEventaKey },
    callback({ central, eventa }, { on }) {
      const forwards = new PortForwards(central, (options, failed, signal) => openNativePortForward(central, options, failed, signal))
      eventa.handleApi<PortsApi>({
        start: value => forwards.start(validatePortForwardRequest(value)),
        list: () => forwards.list(),
        stop: id => forwards.stop(validatePortForwardIdentifier(id)),
      })
      on("stop", () => forwards.close())
    },
  })
})
