import { object, rows, type Invoke } from "./coordinator.ts"

function matches(query: unknown, ...values: unknown[]) {
  return !query || values.some(value => typeof value === "string" && value.toLowerCase().includes(String(query).trim().toLowerCase()))
}

/** Use discovery for permission and load, and pull bounded display fields only
 * from matching live registrations. Never send the model whole session snapshots. */
export async function resolveTarget(invoke: Invoke, input: Record<string, unknown>) {
  const discovery = object(await invoke("deskfleet_remote_machines", {}))
  const { workspace, machine, provider } = input
  const unavailable = rows(discovery.unavailableMachines ?? []).filter(h => matches(machine, h.id, h.name))
    .map(({ id, name, reason }) => ({ id, name, reason }))
  const hosts = rows(discovery.machines).filter(host => {
    const { id, name } = object(host.machine)
    if (!matches(machine, id, name)) return false
    if (object(host.access).allowSessions === true) return true
    unavailable.push({ id, name, reason: "session_access_denied" })
    return false
  }).map(host => ({ id: object(host.machine).id, name: object(host.machine).name, load: object(host.scheduling ?? {}) }))
    .sort((a, b) => Number(a.load.busyScore ?? Infinity) - Number(b.load.busyScore ?? Infinity))
  const offset = Number(input.offset ?? 0)
  const candidates = await Promise.all(hosts.slice(offset, offset + 4).map(async host => {
    const machineId = host.id
    const { busyScore, busyDirectoryWorkspaces, activeLocks, os, arch, cpuUsagePercent, memoryAvailableBytes } = host.load
    const summary = { machineId, name: host.name, os, arch, busyScore, busyDirectoryWorkspaces, activeLocks,
      cpuUsagePercent, memoryAvailableBytes }
    try {
      const snapshot = object(await invoke("deskfleet_remote_machine", { machineId }))
      const workspaces = rows(object(snapshot.catalog).workspaces).filter(w => matches(workspace, w.id, w.name))
      if (!workspaces.length) return { ...summary, workspaces: [] }
      const choices = rows(object(snapshot.providers).providers).filter(p => matches(provider, p.id, p.name, p.template))
      const providers = await Promise.all(choices.slice(0, 4).map(async p => {
        const target = { machineId, provider: p.id }
        const [probe, usage] = await Promise.all([
          invoke("deskfleet_remote_provider_probe", target).then(object).catch(() => null),
          invoke("deskfleet_remote_agent_usage", target).then(rows).catch(() => null),
        ])
        return { provider: p.id, name: p.name, status: probe?.status ?? "unknown", auth: probe?.auth ?? "unknown",
          quota: usage?.slice(0, 6).map(({ label, remaining, resetsAt }) => ({ label, remaining, resetsAt })) ?? null }
      }))
      return { ...summary, providers, moreProviders: choices.length > providers.length,
        workspaces: workspaces.slice(0, 20).map(({ id, name }) => ({ workspaceId: id, name })),
        moreWorkspaces: workspaces.length > 20 }
    } catch {
      return { ...summary, unavailable: true }
    }
  }))
  return { candidates, ...(hosts.length > offset + 4 && { nextOffset: offset + 4 }),
    unavailable: unavailable.slice(0, 20) }
}
