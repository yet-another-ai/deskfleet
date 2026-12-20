import type { Container } from "injeca"
import type { ClientContainerHandle } from "./core/container.ts"
import type { DeskfleetDesktopApi, HostApi } from "./desktop-api.ts"

let configured: HostApi | DeskfleetDesktopApi | undefined
let configuredHandle: ClientContainerHandle | undefined

/** Hosts install their transport and started client container before mounting the shared application. */
export function configureClient(api: HostApi | DeskfleetDesktopApi, containerHandle?: ClientContainerHandle): void {
  configured = api
  if (containerHandle !== undefined) configuredHandle = containerHandle
}

export function getHost(): HostApi {
  if (!configured) throw new Error("The DeskFleet platform adapter has not been configured")
  return configured
}

/** Account hosts may expose local IPC, but only a selected registration owns machine resources. */
export function hasMachine(host: HostApi): host is DeskfleetDesktopApi {
  return "catalog" in host && (!host.central || !!host.target)
}

export function getClient(host: HostApi = getHost()): DeskfleetDesktopApi {
  if (!hasMachine(host)) throw new Error("Select a machine to continue")
  return host
}

export function getClientContainerHandle(): ClientContainerHandle {
  if (!configuredHandle) throw new Error("The DeskFleet client container has not been configured")
  return configuredHandle
}

export function getClientContainer(): Container {
  return getClientContainerHandle().container
}

/** Local-only fixtures can replace the configured adapter between mounts. */
export const client = new Proxy({} as DeskfleetDesktopApi, {
  get: (_target, key) => Reflect.get(getClient(), key),
  set: (_target, key, value) => Reflect.set(getClient(), key, value),
})
