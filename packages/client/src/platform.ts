import type { Container } from "injeca"
import { createClientContainer, type ClientContainerHandle } from "./core/container.ts"
import type { DeskfleetDesktopApi } from "./desktop-api.ts"

let configured: DeskfleetDesktopApi | undefined
let configuredHandle: ClientContainerHandle | undefined
let ownedFallbackHandle: ClientContainerHandle | undefined

/** Hosts install their transport and started client container before mounting the shared application. */
export function configureClient(api: DeskfleetDesktopApi, containerHandle?: ClientContainerHandle): void {
  if (ownedFallbackHandle && ownedFallbackHandle !== containerHandle) {
    void ownedFallbackHandle.dispose()
    ownedFallbackHandle = undefined
  }
  configured = api
  configuredHandle = containerHandle
}

export function getClient(): DeskfleetDesktopApi {
  if (!configured) throw new Error("The DeskFleet platform adapter has not been configured")
  return configured
}

export function getClientContainerHandle(): ClientContainerHandle {
  if (configuredHandle) return configuredHandle
  const api = getClient()
  const fallback = createClientContainer({ api })
  ownedFallbackHandle = fallback
  configuredHandle = fallback
  void fallback.start()
  return fallback
}

export function getClientContainer(): Container {
  return getClientContainerHandle().container
}

/** Resolves lazily so modules can share one host adapter without browser globals. */
export const client = new Proxy({} as DeskfleetDesktopApi, {
  get: (_target, key) => Reflect.get(getClient(), key),
  set: (_target, key, value) => Reflect.set(getClient(), key, value),
})
