import { getClient, getHost, hasMachine } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi, HostApi } from "@deskfleet/client/desktop-api"
import { hasInjectionContext, inject, type InjectionKey } from "vue"

export const platformClientKey: InjectionKey<DeskfleetDesktopApi | HostApi> = Symbol("deskfleet platform client")

/** Capture the owning machine's adapter before asynchronous work can outlive selection. */
export function usePlatformClient(): HostApi {
  return (hasInjectionContext() ? inject(platformClientKey, undefined) : undefined) ?? getHost()
}

/** Account pages and standalone previews may be mounted before a machine is selected. */
export function useOptionalMachineClient(): DeskfleetDesktopApi | undefined {
  const client = usePlatformClient()
  return hasMachine(client) ? client : undefined
}

export function useMachineClient(): DeskfleetDesktopApi {
  return getClient(usePlatformClient())
}
