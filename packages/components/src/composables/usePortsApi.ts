import type { PortsApi } from "@deskfleet/client/ports"
import { portsApiKey } from "@deskfleet/client/sdk/ports"
import { peek, watch as watchInjeca } from "injeca"
import { onScopeDispose, shallowRef, type ShallowRef } from "vue"
import { useUiShell } from "../core/container.ts"

export function usePortsApi(): ShallowRef<PortsApi | undefined> {
  const uiShell = useUiShell()
  const read = (): PortsApi | undefined => {
    const current = peek(uiShell.container, portsApiKey)
    return current.kind === "resolved" ? current.value : undefined
  }
  const api = shallowRef<PortsApi | undefined>(read())
  const stop = watchInjeca(uiShell.container, portsApiKey, () => {
    api.value = read()
  })
  onScopeDispose(stop)
  return api
}
