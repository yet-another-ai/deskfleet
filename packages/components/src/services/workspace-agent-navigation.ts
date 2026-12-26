import type { LocationQuery, LocationQueryRaw, RouteLocationRaw, RouteRecordNameGeneric, Router } from "vue-router"
import type { HostApi } from "@deskfleet/client/desktop-api"

import { createGlobalState, useStorage } from "@vueuse/core"
import { router as appRouter } from "../router/index.ts"

/** The viewing device owns the navigation preference. Machine data stays in its registration. */
export const useWorkspaceAgentMode = createGlobalState(() => useStorage("deskfleet.workspace-agent.enabled", false, undefined, { writeDefaults: false, flush: "sync" }))

export function usesWorkspaceNavigation(client: HostApi, accountAvailable = true): boolean {
  return useWorkspaceAgentMode().value && supportsWorkspaceNavigation(client, accountAvailable)
}

/** The shell can show projects before any selected machine advertises its agent. */
export function supportsWorkspaceNavigation(client: HostApi, accountAvailable = true): boolean {
  return !!(client.remoteWorkspaceAgent || client.superAgent || (accountAvailable && client.localChannels))
}

/** The default agent's private worker directory has no separate project conversation. */
export function isPrivateAgentWorkspace(workspace: { directories: readonly { path: string }[] }): boolean {
  const directory = workspace.directories.length === 1 && workspace.directories[0]
  return !!directory && /(?:^|[\\/])super-agent-files[\\/][a-f0-9]{64}[\\/]?$/.test(directory.path)
}

export interface MachineScopedRouteLike {
  readonly name?: RouteRecordNameGeneric | null
  readonly params?: Readonly<Record<string, unknown>>
  readonly query: LocationQuery
}

export function routeTeamId(
  route: Pick<MachineScopedRouteLike, "query">,
): string | undefined {
  return typeof route.query.team === "string" && route.query.team ? route.query.team : undefined
}

function isPathMachineRouteName(name: RouteRecordNameGeneric | null | undefined): boolean {
  return name === "machine-control" || name === "machine-desktop"
}

const PATH_MACHINE_ROUTE_RE = /^\/machines\/([^/]+)\/(control|desktop)$/u

export function routeMachineId(route: MachineScopedRouteLike): string | undefined {
  if (isPathMachineRouteName(route.name) && typeof route.params?.machineId === "string" && route.params.machineId) {
    return route.params.machineId
  }
  if (typeof route.query.machine === "string" && route.query.machine) return route.query.machine
  if (typeof route.query.superMachine === "string" && route.query.superMachine) return route.query.superMachine
  return undefined
}

/** Qualifies any route destination with its owning `(machine, team)` registration. */
export function withMachineRoute(
  to: RouteLocationRaw,
  machineId: string | undefined,
  teamId?: string,
): RouteLocationRaw {
  if (!machineId) return to
  if (typeof to === "string") {
    const qIndex = to.indexOf("?")
    const path = qIndex >= 0 ? to.slice(0, qIndex) : to
    const params = new URLSearchParams(qIndex >= 0 ? to.slice(qIndex + 1) : "")
    if (!PATH_MACHINE_ROUTE_RE.test(path) && !params.has("machine") && !params.has("superMachine")) {
      params.set("machine", machineId)
    }
    if (teamId && !params.has("team")) params.set("team", teamId)
    const qs = params.toString()
    return qs ? `${path}?${qs}` : path
  }
  const query: LocationQueryRaw = { ...(to.query ?? {}) }
  const isPathMachineRoute = ("name" in to && isPathMachineRouteName(to.name))
    || ("path" in to && typeof to.path === "string" && PATH_MACHINE_ROUTE_RE.test(to.path))
  if (!isPathMachineRoute && query.machine === undefined && query.superMachine === undefined) {
    query.machine = machineId
  }
  if (teamId && query.team === undefined) {
    query.team = teamId
  }
  return { ...to, query }
}

export function pushMachineRoute(
  activeRouter: Pick<Router, "push">,
  account: {
    readonly teamId?: { readonly value?: string }
    syncRouteOwner?: (route: MachineScopedRouteLike) => false | RouteLocationRaw | undefined
  } | undefined,
  machineId: string | undefined,
  destination: RouteLocationRaw,
): void {
  const teamId = account?.teamId?.value
  const qualified = account && machineId
    ? withMachineRoute(destination, machineId, teamId)
    : destination
  const routeLike: MachineScopedRouteLike = typeof qualified === "string"
    ? (() => {
        const qIndex = qualified.indexOf("?")
        const path = qIndex >= 0 ? qualified.slice(0, qIndex) : qualified
        const params = new URLSearchParams(qIndex >= 0 ? qualified.slice(qIndex + 1) : "")
        const query: LocationQuery = Object.fromEntries(params.entries())
        const pathMatch = PATH_MACHINE_ROUTE_RE.exec(path)
        return pathMatch?.[1]
          ? {
              name: pathMatch[2] === "desktop" ? "machine-desktop" : "machine-control",
              params: { machineId: decodeURIComponent(pathMatch[1]) },
              query,
            }
          : { query }
      })()
    : {
        name: "name" in qualified ? qualified.name : undefined,
        params: "params" in qualified && qualified.params ? { ...qualified.params } : undefined,
        query: Object.fromEntries(
          Object.entries(qualified.query ?? {}).flatMap(([k, v]) =>
            v === undefined || v === null ? [] : [[k, Array.isArray(v) ? v.map(String) : String(v)]],
          ),
        ),
      }
  if (activeRouter !== appRouter) {
    const redirect = account?.syncRouteOwner?.(routeLike)
    if (redirect === false) return
    void activeRouter.push(redirect ?? qualified)
    return
  }
  void activeRouter.push(qualified)
}

/** The host can run a different OS than the viewing device. */
export function projectDirectoryName(path: string): string {
  const separator = /^(?:[a-z]:[\\/]|\\\\)/iu.test(path) ? /[\\/]/u : "/"
  return path.split(separator).filter(Boolean).at(-1) ?? path
}

/** Workspace IDs are scoped to one machine in the current Team. */
export function workspaceAgentRoute(machineId: string, workspaceId: string | null, teamId?: string) {
  const query = { machine: machineId, ...(teamId && { team: teamId }) }
  return workspaceId === null ? { name: "workspace-agent", query }
    : { name: "workspace-agent", params: { workspaceId }, query }
}

/** Carry the originating workspace through the existing Worker page, scoped to its machine. */
export function workspaceSessionRoute(machineId: string, workspaceId: string | null, sessionId: string, teamId?: string) {
  return { name: "session", params: { sessionId }, query: { superFrom: workspaceId ?? "", superMachine: machineId, ...(teamId && { team: teamId }) } }
}
