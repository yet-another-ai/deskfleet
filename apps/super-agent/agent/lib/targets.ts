import { object, rows, type Invoke } from "./coordinator.ts"

type Row = Record<string, unknown>
const batchSize = 4
const probeBudget = 4
const normalize = (value: unknown) => typeof value === "string" ? value.trim().toLowerCase() : ""
const matchNames = ["id", "name", "template", "partial", "any"] as const

/** Never substitute a partial match for an exact target that is unavailable. */
function matches<T extends { id?: unknown; name?: unknown; template?: unknown }>(items: T[], query: unknown) {
  const wanted = normalize(query)
  function rank(item: T) {
    const fields = [item.id, item.name, item.template].map(normalize)
    if (!fields[0]) return Infinity
    if (!wanted) return 4
    const exact = fields.indexOf(wanted)
    if (exact >= 0) return exact
    return fields.some(field => field.includes(wanted)) ? 3 : Infinity
  }
  const best = items.reduce((score, item) => Math.min(score, rank(item)), Infinity)
  return { rank: best, kind: matchNames[best], items: Number.isFinite(best) ? items.filter(item => rank(item) === best) : [] }
}

function readiness(probed: boolean, status: unknown, auth: unknown, usage: Row[] | null) {
  if (!probed) return "not_checked"
  if (status === "missing") return "install_required"
  if (status === "invalid") return "invalid_configuration"
  if (status !== "found") return "probe_unknown"
  if (auth === "unauthenticated") return "login_required"
  if (auth !== "authenticated") return "auth_unknown"
  if (!usage?.length || usage.some(({ remaining }) => typeof remaining !== "number" || !Number.isFinite(remaining)
    || remaining < 0 || remaining > 1)) return "quota_unknown"
  if (usage.every(item => item.remaining === 0)) return "quota_exhausted"
  if (usage.some(item => item.remaining === 0)) return "check_quota_limits"
  return "ready"
}

async function inspect(invoke: Invoke, machineId: unknown, choice: Row, probe: boolean) {
  const target = { machineId, provider: choice.id }
  const result = probe ? await invoke("deskfleet_remote_provider_probe", target).then(object).catch(() => null) : null
  const status = result?.status ?? "unknown"
  const auth = result?.auth ?? "unknown"
  // Usage can launch a CLI on the target. Skip it if the executable or login
  // could not be confirmed. Unknown quota never implies zero balance.
  const usage = status === "found" && auth === "authenticated"
    ? await invoke("deskfleet_remote_agent_usage", target).then(rows).catch(() => null) : null
  return {
    provider: choice.id, name: choice.name, status, auth, readiness: readiness(probe, status, auth, usage),
    quota: usage?.slice(0, 6).map(({ label, remaining, resetsAt }) => ({ label, remaining, resetsAt })) ?? null,
  }
}

function priority(readiness: string) {
  if (readiness === "ready") return 0
  if (readiness === "quota_unknown" || readiness === "check_quota_limits") return 1
  if (readiness === "auth_unknown" || readiness === "probe_unknown" || readiness === "not_checked") return 2
  return 3
}

/** Inspect bounded catalog pages first, then probe only the strongest matches.
 * A changing busy score must not cause the next page to skip a Machine. */
export async function resolveTarget(invoke: Invoke, input: Row) {
  const discovery = object(await invoke("deskfleet_remote_machines", {}))
  const offline = rows(discovery.unavailableMachines ?? []).map(({ id, name, reason }) =>
    ({ id, name, reason: reason ?? "unavailable", load: {} as Row }))
  const live = rows(discovery.machines).map(host => {
    const { id, name } = object(host.machine)
    const reason = object(host.access).allowSessions === true ? undefined : "session_access_denied"
    return { id, name, reason, load: object(host.scheduling ?? {}) }
  })
  const { items: machines, kind: machineMatch } = matches([...offline, ...live], input.machine)
  const unavailable = machines.filter(h => h.reason).map(({ id, name, reason }) => ({ id, name, reason }))
  const hosts = machines.filter(h => !h.reason).sort((a, b) => String(a.id).localeCompare(String(b.id)))
  const offset = Number(input.offset ?? 0)
  async function catalog(host: typeof hosts[number]) {
    const { id: machineId, name, load } = host
    const { busyScore, busyDirectoryWorkspaces, activeLocks, os, arch, cpuUsagePercent, memoryAvailableBytes } = load
    const summary = { machineId, name, os, arch, busyScore, busyDirectoryWorkspaces, activeLocks,
      cpuUsagePercent, memoryAvailableBytes }
    try {
      const snapshot = object(await invoke("deskfleet_remote_machine", { machineId }))
      if (snapshot.access && object(snapshot.access).allowSessions !== true) {
        return { summary, reason: "session_access_denied" } as const
      }
      const workspaces = matches(rows(object(snapshot.catalog).workspaces), input.workspace)
      if (!workspaces.items.length) return { summary, reason: "workspace_not_found" } as const
      const choices = matches(rows(object(snapshot.providers).providers), input.provider)
      return { summary, workspaces, choices }
    } catch {
      return { summary, reason: "catalog_unavailable" } as const
    }
  }

  let cursor = offset
  const scanned: Awaited<ReturnType<typeof catalog>>[] = []
  // Search past an empty page or a page containing only substring matches.
  // Cap discovery even on a large fleet and expose the remaining cursor.
  while (cursor < hosts.length && cursor - offset < 3 * batchSize) {
    const batch = hosts.slice(cursor, cursor + batchSize)
    scanned.push(...await Promise.all(batch.map(catalog)))
    cursor += batch.length
    if (scanned.some(h => h.workspaces && h.workspaces.kind !== "partial" &&
      h.choices.items.length && h.choices.kind !== "partial")) break
  }
  const matched = scanned.filter(h => h.workspaces !== undefined)
    .sort((a, b) => a.workspaces.rank - b.workspaces.rank || a.choices.rank - b.choices.rank ||
      Number(a.summary.busyScore ?? Infinity) - Number(b.summary.busyScore ?? Infinity))
  const best = matched[0]
  const selected = matched.filter(h => h.workspaces.rank === best?.workspaces.rank && h.choices.rank === best.choices.rank)
  const candidates = await Promise.all(selected.map(async ({ summary, workspaces, choices }, index) => {
    // Share a fixed probe budget across machines before inspecting alternatives.
    const providers = await Promise.all(choices.items.slice(0, 12).map((choice, i) =>
      inspect(invoke, summary.machineId, choice, index + i * selected.length < probeBudget)))
    providers.sort((a, b) => priority(a.readiness) - priority(b.readiness))
    return { ...summary, providers, moreProviders: choices.items.length > providers.length,
      workspaceMatch: workspaces.kind, providerMatch: choices.kind,
      workspaces: workspaces.items.slice(0, 20).map(({ id, name }) => ({ workspaceId: id, name })),
      moreWorkspaces: workspaces.items.length > 20,
      readiness: providers[0]?.readiness ?? "provider_not_found" }
  }))
  candidates.sort((a, b) => priority(a.readiness) - priority(b.readiness))
  const failed = scanned.filter(h => h.reason && h.reason !== "workspace_not_found")
    .map(h => ({ ...h.summary, unavailable: true, reason: h.reason }))
  const ambiguous = [
    ...(selected.length > 1 || (input.machine && machines.length > 1) ? ["machine"] : []),
    ...(selected.some(h => h.workspaces.items.length > 1) ? ["workspace"] : []),
    ...(selected.some(h => h.choices.items.length > 1) ? ["provider"] : []),
  ]
  const more = cursor < hosts.length
  function resolution() {
    if (more) return "check_next_page"
    if (!machines.length) return "machine_not_found"
    if (!hosts.length) return "machine_unavailable"
    if (!best) return failed[0]?.reason ?? "workspace_not_found"
    if (!best.choices.items.length) return "provider_not_found"
    if (ambiguous.length) return "ambiguous"
    if (candidates[0]?.readiness === "ready" &&
      [machineMatch, best.workspaces.kind, best.choices.kind].includes("partial")) return "confirm_partial_match"
    return candidates[0]!.readiness
  }
  return { resolution: resolution(), machineMatch, ambiguous, candidates: [...candidates, ...failed],
    ...(more && { nextOffset: cursor }), unavailable: unavailable.slice(0, 20) }
}
