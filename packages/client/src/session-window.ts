export interface SessionWindowTarget {
  sessionId: string
  teamId?: string
  machineId?: string
}

export interface SessionWindowHost {
  platform: "darwin" | "linux" | "win32" | "web"
  mobile?: boolean
  openSessionWindow?: (target: SessionWindowTarget) => Promise<void> | void
}

export function canOpenSessionInNewWindow(host: SessionWindowHost): boolean {
  if (host.openSessionWindow) return true
  if (host.mobile) return false
  if (host.platform !== "web") return true
  // iOS/iPadOS Home Screen WebClips (`navigator.standalone === true`) only support a single scene.
  return !(typeof navigator !== "undefined" && (navigator as Navigator & { standalone?: boolean }).standalone === true)
}

export function sessionWindowHash(target: SessionWindowTarget): string {
  const params = new URLSearchParams({ window: "session" })
  if (target.teamId) params.set("teamId", target.teamId)
  if (target.machineId) params.set("machineId", target.machineId)
  return `#/sessions/${encodeURIComponent(target.sessionId)}?${params.toString()}`
}

export function parseSessionWindowHash(hash: string): SessionWindowTarget | undefined {
  const [path = "", query = ""] = (hash.startsWith("#") ? hash.slice(1) : hash).split("?")
  const match = /^\/sessions\/([^/]+)$/u.exec(path)
  const params = new URLSearchParams(query)
  if (!match?.[1] || match[1] === "archived" || params.get("window") !== "session") return undefined
  try {
    const sessionId = decodeURIComponent(match[1])
    const teamId = params.get("teamId") || undefined
    const machineId = params.get("machineId") || undefined
    return { sessionId, ...(teamId ? { teamId } : {}), ...(machineId ? { machineId } : {}) }
  } catch {
    return undefined
  }
}

export function sessionWindowKey(target: SessionWindowTarget): string {
  return JSON.stringify([target.teamId ?? "", target.machineId ?? "", target.sessionId])
}

export function openSessionInNewWindow(
  target: SessionWindowTarget,
  host?: Pick<SessionWindowHost, "openSessionWindow">,
): void {
  if (host?.openSessionWindow) {
    void Promise.resolve(host.openSessionWindow(target)).catch(error => {
      console.error("Could not open session window", error)
    })
    return
  }
  window.open(
    `${window.location.origin}${window.location.pathname}${sessionWindowHash(target)}`,
    "_blank",
    "popup,width=1120,height=780",
  )
}
