import { inject, onBeforeUnmount, provide, type InjectionKey } from "vue"

export type SidebarLocateTarget =
  | { kind: "session"; sessionId: string }
  | { kind: "super-agent"; sessionKey: string }

export type SidebarRevealHandler = (target: SidebarLocateTarget) => void

export interface SidebarLocateRegistry {
  register(handler: SidebarRevealHandler): () => void
  reveal(target: SidebarLocateTarget): void
}

const sidebarLocateKey: InjectionKey<SidebarLocateRegistry> = Symbol("deskfleet sidebar locate")

export function provideSidebarLocate(): SidebarLocateRegistry {
  const handlers = new Set<SidebarRevealHandler>()
  const registry: SidebarLocateRegistry = {
    register(handler) {
      handlers.add(handler)
      return () => { handlers.delete(handler) }
    },
    reveal(target) {
      for (const handler of handlers) handler(target)
    },
  }
  provide(sidebarLocateKey, registry)
  return registry
}

export function useSidebarReveal(handler: SidebarRevealHandler): void {
  const registry = inject(sidebarLocateKey, undefined)
  if (!registry) return
  const unregister = registry.register(handler)
  onBeforeUnmount(unregister)
}
