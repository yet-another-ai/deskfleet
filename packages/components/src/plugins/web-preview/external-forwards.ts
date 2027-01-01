import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { PortForward, PortForwardTarget, PortsApi } from "@deskfleet/client/ports"
import { defineStore } from "pinia"
import { onScopeDispose, shallowReactive, watch } from "vue"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { formatForwardedLoopbackUrl, formatWebPreviewUrl, openExternalLoopbackUrl, type WebPreviewTarget } from "./web-preview.ts"

type SessionWatch = "pending" | "archived" | "active"
interface Entry { ports: PortsApi; owners: Set<string>; forward?: PortForward; pending?: Promise<PortForward> }
export interface ExternalForwardHandoff {
  forward: PortForward
  releasePanelOwnership: () => boolean
  restorePanelOwnership?: () => boolean
}

export const useExternalWebPreviewForwardsStore = defineStore("web-preview-external-forwards", () => {
  const agents = useAgentSessionsStore()
  const entries = new Map<string, Entry>()
  const watched = shallowReactive(new Map<string, SessionWatch>())
  const archiveOf = (id: string) => agents.sessions[id]?.archiveState ?? agents.views[id]?.snapshot?.session.archiveState

  function releaseEntryOwner(key: string, entry: Entry, owner: string, keepId?: string): void {
    if (!entry.owners.delete(owner) || entry.owners.size > 0) return
    if (entries.get(key) === entry) entries.delete(key)
    if (entry.forward && entry.forward.id !== keepId) void entry.ports.stop(entry.forward.id).catch(() => {})
  }
  function releaseOwner(owner: string): void {
    for (const [key, entry] of entries) releaseEntryOwner(key, entry, owner)
  }

  watch(() => [...watched.keys()].map(id => `${id}:${archiveOf(id) ?? ""}`).join("|"), () => {
    for (const [id, prev] of watched) {
      const cur = archiveOf(id)
      if (cur === "active") { if (prev !== "active") watched.set(id, "active"); continue }
      if (cur ? prev !== "active" : prev === "pending") { if (cur && prev === "pending") watched.set(id, "archived"); continue }
      watched.delete(id)
      releaseOwner(`session:${id}`)
    }
  })

  onScopeDispose(() => {
    for (const entry of entries.values()) if (entry.forward) void entry.ports.stop(entry.forward.id).catch(() => {})
    entries.clear()
    watched.clear()
  })

  async function openExternal(opts: {
    client: Pick<DeskfleetDesktopApi, "openExternal">; ports?: PortsApi; target: WebPreviewTarget; local: boolean
    sessionId?: string; portTarget?: PortForwardTarget; handoff?: ExternalForwardHandoff; unavailableMessage?: string
  }): Promise<string> {
    if (opts.local) return openExternalLoopbackUrl(opts.client, formatWebPreviewUrl(opts.target, true))
    const { ports, portTarget, target, sessionId, handoff } = opts
    if (!ports || !portTarget) throw new Error(opts.unavailableMessage ?? "Port forwarding is unavailable")

    const owner = sessionId ? `session:${sessionId}` : "machine"
    if (sessionId) {
      const cur = archiveOf(sessionId), prev = watched.get(sessionId)
      watched.set(sessionId, prev === "active" || cur === "active" ? "active" : prev === "archived" || cur ? "archived" : "pending")
    }

    const key = `${portTarget.teamId}:${portTarget.machineId}:${target.host}:${target.port}`
    let entry = entries.get(key)
    if (entry && entry.ports !== ports) { entries.delete(key); if (entry.forward) void entry.ports.stop(entry.forward.id).catch(() => {}); entry = undefined }
    if (!entry) entries.set(key, (entry = { ports, owners: new Set() }))
    const hadOwner = entry.owners.has(owner)
    entry.owners.add(owner)

    const current = entry
    let adoptedId: string | undefined
    let fresh = false
    try {
      const forward = await (current.pending ??= (async () => {
        const cancelled = () => entries.get(key) !== current || current.owners.size === 0
        const list = current.forward || handoff ? await ports.list().catch(() => undefined) : undefined
        const alive = (id: string) => !list || list.some(item => item.id === id)
        if (current.forward && !alive(current.forward.id)) current.forward = undefined
        if (cancelled()) throw new Error("Port forwarding cancelled")
        let res = current.forward
        if (!res && handoff && alive(handoff.forward.id) && handoff.releasePanelOwnership()) { adoptedId = handoff.forward.id; res = handoff.forward }
        if (!res) { fresh = true; res = await ports.start({ target: portTarget, targetHost: target.host, targetPort: target.port }) }
        if (cancelled()) {
          if (!adoptedId || !handoff?.restorePanelOwnership?.()) void ports.stop(res.id).catch(() => {})
          throw new Error("Port forwarding cancelled")
        }
        return (current.forward = res)
      })().finally(() => {
        current.pending = undefined
        if (!current.forward && entries.get(key) === current) entries.delete(key)
      }))
      return await openExternalLoopbackUrl(opts.client, formatForwardedLoopbackUrl(target, forward.localPort, true))
    } catch (error) {
      if (!hadOwner || ((fresh || Boolean(adoptedId)) && current.owners.size === 1 && current.owners.has(owner))) {
        releaseEntryOwner(key, current, owner, adoptedId && handoff?.restorePanelOwnership?.() ? adoptedId : undefined)
      }
      if (sessionId && ![...entries.values()].some(e => e.owners.has(owner))) watched.delete(sessionId)
      throw error
    }
  }

  return { openExternal }
})
