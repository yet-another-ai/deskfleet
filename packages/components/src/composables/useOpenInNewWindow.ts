import { getActivePinia } from "pinia"
import { hasInjectionContext, inject } from "vue"
import { routerKey, type RouteLocationRaw } from "vue-router"
import {
  buildRendererWindowHash,
  canOpenRendererWindow,
  openRendererWindowHash,
  type RendererWindowOptions,
  type WindowChromeMode,
} from "@deskfleet/client/session-window"
import { router as defaultRouter } from "../router/index.ts"
import { encodePanelAddress } from "../services/shell-scope.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useAccountSession } from "./useAccountSession.ts"
import { usePlatformClient } from "./usePlatformClient.ts"

export interface OpenInNewWindowRouteOptions extends Omit<RendererWindowOptions, "panelId" | "panelState" | "panelRef"> {
  readonly panel?: {
    readonly id: string
    readonly state?: unknown
  }
}

export function useOpenInNewWindow() {
  const client = usePlatformClient()
  const account = useAccountSession()
  const activeRouter = (hasInjectionContext() ? inject(routerKey, undefined) : undefined) ?? defaultRouter
  const pinia = getActivePinia()
  const layout = pinia ? useLayoutStore(pinia) : undefined

  function canOpen(target?: {
    readonly mode: WindowChromeMode
    readonly path?: string
    readonly machineId?: string
    readonly workspaceId?: string | null
    readonly panelId?: string
  }): boolean {
    if (!canOpenRendererWindow(client, target)) return false
    if (target && layout?.shellScope.isScopedWindowFor(target)) return false
    return true
  }

  function openRoute(to: RouteLocationRaw, options: OpenInNewWindowRouteOptions): void {
    const resolved = activeRouter.resolve(to)
    const teamId = options.teamId ?? account?.teamId?.value
    const { panel, ...rest } = options
    const encodedPanel = panel ? encodePanelAddress(panel.id, panel.state) : undefined
    const hash = buildRendererWindowHash(resolved.fullPath, {
      ...rest,
      ...(teamId ? { teamId } : {}),
      ...encodedPanel,
    })
    openRendererWindowHash(hash, options.mode, client)
  }

  return { canOpen, openRoute }
}
