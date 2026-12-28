import type { RouteLocationNormalizedLoaded } from "vue-router"
import {
  parseRendererWindowHash,
  type RendererWindowDescriptor,
  type WindowChromeMode,
} from "@deskfleet/client/session-window"
import { isPrivateAgentWorkspace } from "./workspace-agent-navigation.ts"

const PANEL_REF_PREFIX = "deskfleet.panel-ref:"
const MAX_INLINE_PANEL_STATE = 4096

export function encodePanelAddress(
  panelId: string,
  state?: unknown,
): { readonly panelId: string; readonly panelState?: string; readonly panelRef?: string } {
  if (state === undefined) return { panelId }
  const json = JSON.stringify(state)
  if (json.length <= MAX_INLINE_PANEL_STATE) return { panelId, panelState: json }
  try {
    const panelRef = crypto.randomUUID()
    localStorage.setItem(`${PANEL_REF_PREFIX}${panelRef}`, json)
    return { panelId, panelRef }
  } catch {
    return { panelId, panelState: json }
  }
}

export function decodePanelAddress(
  descriptor: Pick<RendererWindowDescriptor, "panelId" | "panelState" | "panelRef"> | undefined,
): { readonly id: string; readonly state?: unknown } | undefined {
  if (!descriptor?.panelId) return undefined
  if (descriptor.panelState) {
    try {
      return { id: descriptor.panelId, state: JSON.parse(descriptor.panelState) }
    } catch {
      return { id: descriptor.panelId }
    }
  }
  if (descriptor.panelRef) {
    const key = `${PANEL_REF_PREFIX}${descriptor.panelRef}`
    try {
      const cached = sessionStorage.getItem(key)
      if (cached) return { id: descriptor.panelId, state: JSON.parse(cached) }
      const transferred = localStorage.getItem(key)
      if (transferred) {
        localStorage.removeItem(key)
        sessionStorage.setItem(key, transferred)
        return { id: descriptor.panelId, state: JSON.parse(transferred) }
      }
    } catch {
      // Restricted storage falls back to stateless panel opening.
    }
  }
  return { id: descriptor.panelId }
}

export interface InitialWindowDescriptor extends RendererWindowDescriptor {
  readonly fullPath?: string
}

/** Parse an explicit multi-window descriptor from the hash/route on every platform, including Capacitor multi-window hosts that still set `mobile: true`. */
export function resolveInitialWindowDescriptor(
  hash: string,
  route: Pick<RouteLocationNormalizedLoaded, "fullPath">,
): InitialWindowDescriptor | undefined {
  const fromHash = parseRendererWindowHash(hash)
  if (fromHash) return { ...fromHash, fullPath: hash.startsWith("#") ? hash.slice(1) : hash }
  const fromRoute = parseRendererWindowHash(`#${route.fullPath}`)
  return fromRoute ? { ...fromRoute, fullPath: route.fullPath } : undefined
}

export interface ShellScope {
  readonly mode: WindowChromeMode
  readonly chromeless: boolean
  readonly showGlobalNavigation: boolean
  readonly path?: string
  readonly fullPath?: string
  readonly teamId?: string
  readonly machineId?: string
  readonly workspaceId?: string | null
  readonly panel?: {
    readonly id: string
    readonly state?: unknown
  }
  filterMachines<T extends { readonly id: string }>(items: readonly T[]): T[]
  allowsWorkspace(machineId: string, workspaceId: string | null): boolean
  allowsUnassignedSessions(machineId: string): boolean
  allowsPin(
    item: { readonly machineId: string; readonly sessionId: string },
    resolveWorkspace: (sessionId: string) => { readonly id: string; readonly directories: readonly { readonly path: string }[] } | undefined,
  ): boolean
  isScopedWindowFor(target: {
    readonly mode: WindowChromeMode
    readonly path?: string
    readonly machineId?: string
    readonly workspaceId?: string | null
  }): boolean
}

export function createShellScope(descriptor: InitialWindowDescriptor | undefined): ShellScope {
  const mode: WindowChromeMode = descriptor?.mode ?? "full"
  const chromeless = mode === "chromeless"
  const showGlobalNavigation = mode === "full"
  const machineId = descriptor?.machineId
  const workspaceId = mode === "workspace" ? descriptor?.workspaceId : undefined
  const panel = decodePanelAddress(descriptor)

  return {
    mode,
    chromeless,
    showGlobalNavigation,
    path: descriptor?.path,
    fullPath: descriptor?.fullPath ?? descriptor?.path,
    teamId: descriptor?.teamId,
    machineId,
    workspaceId,
    panel,
    filterMachines(items) {
      if ((mode === "machine" || mode === "workspace") && machineId) {
        return items.filter(item => item.id === machineId)
      }
      return [...items]
    },
    allowsWorkspace(targetMachineId, targetWorkspaceId) {
      if (mode === "full") return true
      if (mode === "machine") return targetMachineId === machineId
      if (mode === "workspace") {
        return targetMachineId === machineId && targetWorkspaceId === workspaceId
      }
      return false
    },
    allowsUnassignedSessions(targetMachineId) {
      if (mode === "full") return true
      if (mode === "machine") return targetMachineId === machineId
      return false
    },
    allowsPin(item, resolveWorkspace) {
      if ((mode === "machine" || mode === "workspace") && machineId && item.machineId !== machineId) {
        return false
      }
      if (mode === "workspace") {
        const ws = resolveWorkspace(item.sessionId)
        return workspaceId === null
          ? Boolean(ws && isPrivateAgentWorkspace(ws))
          : ws?.id === workspaceId
      }
      return true
    },
    isScopedWindowFor(target) {
      if (target.mode === "chromeless") {
        return chromeless && (!target.path || descriptor?.path === target.path)
      }
      if (target.mode === "machine") {
        return (mode === "machine" || mode === "workspace") && machineId === target.machineId
      }
      if (target.mode === "workspace") {
        return mode === "workspace" && machineId === target.machineId && workspaceId === target.workspaceId
      }
      return false
    },
  }
}
