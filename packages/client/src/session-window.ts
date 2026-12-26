export interface SessionWindowTarget {
  sessionId: string
  teamId?: string
  machineId?: string
}

/**
 * Route-agnostic window chrome and sidebar scope modes.
 * Electron and the client shell inspect only this generic descriptor rather than business routes.
 */
export type WindowChromeMode = "chromeless" | "machine" | "workspace" | "full"

export interface RendererWindowOptions {
  readonly mode: WindowChromeMode
  readonly teamId?: string
  readonly machineId?: string
  /** Named workspace ID, or `null` for the default workspace when `mode === "workspace"`. */
  readonly workspaceId?: string | null
  readonly panelId?: string
  readonly panelState?: string
  readonly panelRef?: string
}

export interface RendererWindowDescriptor extends RendererWindowOptions {
  readonly path: string
  readonly windowKey: string
}

export interface SessionWindowHost {
  platform: "darwin" | "linux" | "win32" | "web"
  mobile?: boolean
  openSessionWindow?: (target: SessionWindowTarget) => Promise<void> | void
}

function isStandaloneWebClip(): boolean {
  return typeof navigator !== "undefined"
    && (navigator as Navigator & { standalone?: boolean }).standalone === true
}

export function extractStandaloneSessionTarget(
  target: {
    readonly mode: WindowChromeMode
    readonly path?: string
    readonly teamId?: string
    readonly machineId?: string
    readonly panelId?: string
  },
): SessionWindowTarget | undefined {
  if (target.mode !== "chromeless" || target.panelId || !target.path) return undefined
  const match = /^\/sessions\/([^/]+)$/u.exec(target.path)
  if (!match?.[1] || match[1] === "archived") return undefined
  try {
    const sessionId = decodeURIComponent(match[1])
    if (!sessionId) return undefined
    return {
      sessionId,
      ...(target.teamId ? { teamId: target.teamId } : {}),
      ...(target.machineId ? { machineId: target.machineId } : {}),
    }
  } catch {
    return undefined
  }
}

export function canOpenRendererWindow(
  host: SessionWindowHost,
  target?: {
    readonly mode: WindowChromeMode
    readonly path?: string
    readonly panelId?: string
  },
): boolean {
  if (host.openSessionWindow && target && extractStandaloneSessionTarget(target)) {
    return true
  }
  if (host.mobile) return false
  if (host.platform !== "web") return true
  // iOS/iPadOS Home Screen WebClips (`navigator.standalone === true`) only support a single scene.
  return !isStandaloneWebClip()
}

export function rendererWindowDimensions(mode: WindowChromeMode): {
  width: number
  height: number
  minWidth: number
  minHeight: number
} {
  if (mode === "chromeless") return { width: 1120, height: 780, minWidth: 720, minHeight: 520 }
  if (mode === "full") return { width: 1360, height: 840, minWidth: 960, minHeight: 560 }
  return { width: 1280, height: 820, minWidth: 880, minHeight: 560 }
}

/** Attaches generic window scope metadata to any resolved Vue Router hash or path. */
export function buildRendererWindowHash(
  routeHashOrPath: string,
  options: RendererWindowOptions,
): string {
  const clean = routeHashOrPath.startsWith("#") ? routeHashOrPath.slice(1) : routeHashOrPath
  const qIndex = clean.indexOf("?")
  const rawPath = qIndex >= 0 ? clean.slice(0, qIndex) : clean
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`
  const params = new URLSearchParams(qIndex >= 0 ? clean.slice(qIndex + 1) : "")

  params.set("window", options.mode)
  if (options.teamId) params.set("team", options.teamId)
  if (options.machineId && !params.get("superMachine")) params.set("machine", options.machineId)

  if (options.mode === "workspace") {
    if (options.workspaceId === null) {
      params.delete("workspaceId")
      params.set("defaultWorkspace", "1")
    } else if (options.workspaceId) {
      params.delete("defaultWorkspace")
      params.set("workspaceId", options.workspaceId)
    }
  }

  if (options.panelId) {
    params.set("panel", options.panelId)
    if (options.panelState) params.set("panelState", options.panelState)
    else params.delete("panelState")
    if (options.panelRef) params.set("panelRef", options.panelRef)
    else params.delete("panelRef")
  } else {
    params.delete("panel")
    params.delete("panelState")
    params.delete("panelRef")
  }

  return `#${path}?${params.toString()}`
}

/** Parses generic window chrome/scope metadata from any hash route without coupling to business pages. */
export function parseRendererWindowHash(hash: string): RendererWindowDescriptor | undefined {
  const clean = hash.startsWith("#") ? hash.slice(1) : hash
  const qIndex = clean.indexOf("?")
  if (qIndex < 0) return undefined
  const path = clean.slice(0, qIndex)
  if (!path.startsWith("/")) return undefined

  const params = new URLSearchParams(clean.slice(qIndex + 1))
  const rawMode = params.get("window")
  if (rawMode !== "chromeless" && rawMode !== "machine" && rawMode !== "workspace" && rawMode !== "full") {
    return undefined
  }

  const teamId = params.get("team") || undefined
  const pathMachineMatch = /^\/machines\/([^/]+)\/control$/u.exec(path)
  const pathMachineId = pathMachineMatch?.[1] ? decodeURIComponent(pathMachineMatch[1]) : undefined
  const machineId = params.get("machine") || params.get("superMachine") || pathMachineId || undefined
  const panelId = params.get("panel") || undefined
  const panelState = params.get("panelState") || undefined
  const panelRef = params.get("panelRef") || undefined

  if (rawMode === "machine") {
    if (!machineId) return undefined
    return {
      mode: "machine",
      path,
      machineId,
      ...(teamId ? { teamId } : {}),
      windowKey: JSON.stringify(["machine", teamId ?? "", machineId]),
    }
  }

  if (rawMode === "workspace") {
    if (!machineId) return undefined
    const rawWs = params.get("workspaceId")
    const isDefault = params.get("defaultWorkspace") === "1"
    if (!rawWs && !isDefault) return undefined
    const workspaceId = isDefault ? null : rawWs!
    return {
      mode: "workspace",
      path,
      machineId,
      workspaceId,
      ...(teamId ? { teamId } : {}),
      windowKey: JSON.stringify(["workspace", teamId ?? "", machineId, workspaceId ?? "__default__"]),
    }
  }

  return {
    mode: rawMode,
    path,
    ...(teamId ? { teamId } : {}),
    ...(machineId ? { machineId } : {}),
    ...(panelId ? { panelId } : {}),
    ...(panelState ? { panelState } : {}),
    ...(panelRef ? { panelRef } : {}),
    windowKey: JSON.stringify([rawMode, path, teamId ?? "", machineId ?? "", panelId ?? "", panelState ?? "", panelRef ?? ""]),
  }
}

export function openRendererWindowHash(
  hash: string,
  mode: WindowChromeMode,
  host?: Pick<SessionWindowHost, "openSessionWindow">,
): void {
  const normalized = hash.startsWith("#") ? hash : `#${hash}`
  if (host?.openSessionWindow) {
    const descriptor = parseRendererWindowHash(normalized)
    const sessionTarget = descriptor ? extractStandaloneSessionTarget(descriptor) : undefined
    if (sessionTarget) {
      void Promise.resolve(host.openSessionWindow(sessionTarget)).catch(error => {
        console.error("Could not open session window", error)
      })
      return
    }
  }
  const { width, height } = rendererWindowDimensions(mode)
  window.open(
    `${window.location.origin}${window.location.pathname}${normalized}`,
    "_blank",
    `popup,width=${width},height=${height}`,
  )
}
