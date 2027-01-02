import { once } from "node:events"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import type { CentralTransport } from "@deskfleet/client/central-transport"
import { daemonHostOwner } from "@deskfleet/client/core/owner"
import {
  checkAccessibilityAccess, checkFullDiskAccess, checkLinuxDesktopAccess, checkScreenCaptureAccess,
  closeLinuxDesktopAccess, linuxDesktopBackend, nativeInfo,
  requestAccessibilityAccess, requestFullDiskAccess, requestLinuxDesktopAccess, requestScreenCaptureAccess,
  stopAllAndroidEmulators, waitLinuxDesktopAccessChange,
} from "@deskfleet/native"
import { createContainer, createNoopLogger, dispose, peek, provide, start, stop, type Logger } from "injeca"
import type { AgentProvider } from "./acp/connection.ts"
import type { AgentQuotaAuthority } from "./agent/quotas.ts"
import { daemonControlDirectory } from "./control/discovery.ts"
import { startControlServer } from "./control/server.ts"
import { LinuxDesktopPermissions, type LinuxDesktopPermissionApi } from "./desktop/linux-permissions.ts"
import { DesktopPermissions } from "./desktop/permissions.ts"
import type { DaemonCatalog } from "./machine/catalog.ts"
import { PeerSessions } from "./peers/peer-sessions.ts"
import type { ShutdownParams } from "@deskfleet/protocol/control"
import type { routeSuperMessage } from "./super-agent/router.ts"

export async function startDaemon(port = 0, options: {
  controlDirectory?: string
  requestScreenCaptureAccess?: () => Promise<boolean | null>
  requestAccessibilityAccess?: () => Promise<boolean | null>
  requestFullDiskAccess?: () => Promise<boolean | null>
  checkScreenCaptureAccess?: () => Promise<boolean | null>
  checkAccessibilityAccess?: () => Promise<boolean | null>
  checkFullDiskAccess?: () => Promise<boolean | null>
  /** macOS welcome setup guides requests over IPC; Wayland always authorizes at startup. */
  permissionMode?: "automatic" | "guided"
  /** In-process permission fixtures; production uses the current platform. */
  permissionPlatform?: NodeJS.Platform
  linuxDesktopAccess?: LinuxDesktopPermissionApi
  linuxDesktopBackend?: "wayland" | "x11" | null
  agentProvider?: AgentProvider
  superRoute?: typeof routeSuperMessage
  agentQuotas?: AgentQuotaAuthority
  auvPath?: string
  workspaceDirectory?: string
  openCatalog?: Parameters<DaemonCatalog["init"]>[0]
  /** The embedding desktop host supplies its system-proxy-aware backend transport. */
  centralTransport?: CentralTransport
  /** Override spawned Android Emulator shutdown for deterministic tests. */
  stopAllAndroidEmulators?: () => Promise<number | void>
  /** Invoked after a control client's `shutdown` RPC is acknowledged and daemon teardown begins. */
  onShutdownRequested?: (params: ShutdownParams) => void
  logger?: Logger
} = {}) {
  const logger = options.logger ?? createNoopLogger()
  const owner = daemonHostOwner()
  const hostContainer = createContainer({ owner, logger })
  const activeContainer = createContainer({ parent: hostContainer, owner, logger })

  const isLinux = (options.permissionPlatform ?? process.platform) === "linux"
  const backend = isLinux ? (options.linuxDesktopBackend !== undefined ? options.linuxDesktopBackend : linuxDesktopBackend()) : undefined
  const controlDirectory = options.controlDirectory ?? daemonControlDirectory()

  let resolveClosed!: () => void
  let rejectClosed!: (error: unknown) => void
  const closed = new Promise<void>((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject })
  void closed.catch(() => {})

  let closing = false
  const close = (): Promise<void> => {
    if (!closing) {
      closing = true
      void (async () => {
        const failures: unknown[] = []
        // Phase 1: stop active host services (Wayland portal -> control.stop() -> peers -> health) while discovery stays bound.
        try { await stop(activeContainer) } catch (error) { failures.push(error) }
        // Phase 2: close registration catalogs, IPC socket, and remove discovery last.
        try { await dispose(hostContainer) } catch (error) { failures.push(error) }
        if (failures.length) throw new AggregateError(failures, "Daemon shutdown failed")
      })().then(resolveClosed, rejectClosed)
    }
    return closed
  }

  let peersClosing: Promise<void> | undefined
  let healthClosing: Promise<void> | undefined
  let latestAddress = ""
  let latestPeers: PeerSessions | undefined
  let latestControl: Awaited<ReturnType<typeof startControlServer>> | undefined

  const permissions = provide(hostContainer, "daemon:permissions", () => new DesktopPermissions(backend))
  provide(hostContainer, "daemon:android-emulators", ({ on }) => {
    const cleanup = options.stopAllAndroidEmulators ?? stopAllAndroidEmulators
    on("stop", async () => { await cleanup() })
    return true
  })
  const peers = provide(hostContainer, "daemon:peers", ({ on }) => {
    const value = latestPeers = new PeerSessions()
    on("stop", () => peersClosing ??= Promise.resolve().then(() => value.closeAll()))
    return value
  })
  const health = provide(hostContainer, "daemon:health", async ({ on }) => {
    const native = nativeInfo()
    const server = createServer((request, response) => {
      if (request.method === "GET" && request.url === "/healthz") {
        response.writeHead(200, { "content-type": "application/json" })
        response.end(JSON.stringify({ status: "ok", native }))
        return
      }
      response.writeHead(404)
      response.end()
    })
    server.listen(port, "127.0.0.1")
    await once(server, "listening")
    const address = latestAddress = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    on("stop", () => healthClosing ??= Promise.resolve().then(() => server[Symbol.asyncDispose]()))
    return { server, address }
  })
  const control = provide(hostContainer, "daemon:control", {
    dependsOn: { peers, permissions },
    async build({ dependsOn, on }) {
      const value = latestControl = await startControlServer(
        dependsOn.peers, controlDirectory, undefined, undefined, params => {
          void close()
          options.onShutdownRequested?.(params)
        },
        dependsOn.permissions, options.agentProvider,
        {
          parentContainer: hostContainer, openCatalog: options.openCatalog, agentQuotas: options.agentQuotas,
          superRoute: options.superRoute, centralTransport: options.centralTransport,
          ...(options.auvPath ? { auvPath: options.auvPath } : {}),
          ...(options.workspaceDirectory ? { workspaceDirectory: options.workspaceDirectory } : {}),
        },
      )
      on("stop", () => value.close())
      return value
    },
  })

  // Stage 2: active host lifecycle (reverse-topo stops permissions -> control.stop() -> peers & health before discovery release).
  const peersLifecycle = provide(activeContainer, "daemon:peers-lifecycle", {
    dependsOn: { peers, health },
    build({ dependsOn, on }) {
      on("stop", async () => {
        const failures: unknown[] = []
        try { await (peersClosing ??= Promise.resolve().then(() => dependsOn.peers.closeAll())) } catch (error) { failures.push(error) }
        try { await (healthClosing ??= Promise.resolve().then(() => dependsOn.health.server[Symbol.asyncDispose]())) } catch (error) { failures.push(error) }
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, "Failed to stop host peers and health server")
      })
      return true
    },
  })
  const controlActive = provide(activeContainer, "daemon:control-active", {
    dependsOn: { control, peersLifecycle },
    build({ dependsOn, on }) {
      on("stop", () => dependsOn.control.stop())
      return true
    },
  })
  provide(activeContainer, "daemon:permissions-active", {
    dependsOn: { permissions, control, controlActive },
    build({ dependsOn, on, effect }) {
      const linux = isLinux ? new LinuxDesktopPermissions(controlDirectory, options.linuxDesktopAccess ?? {
        request: requestLinuxDesktopAccess, check: checkLinuxDesktopAccess, close: closeLinuxDesktopAccess, subscribe: watchLinuxDesktopAccess,
      }, backend) : undefined
      effect(() => dependsOn.permissions.onChange(() => dependsOn.control.registrations.desktopCapabilitiesChanged()))
      effect(() => {
        const stopReporting = dependsOn.permissions.onChange(({ fullDiskAccessPermission }) => {
          if (fullDiskAccessPermission.status === "checking" || fullDiskAccessPermission.status === "requesting") return
          stopReporting()
          if (fullDiskAccessPermission.status === "denied" || fullDiskAccessPermission.status === "error") {
            console.error("Local Agent file access: enable Full Disk Access for the app or executable hosting the daemon in macOS System Settings > Privacy & Security, then restart it.",
              fullDiskAccessPermission.error ?? "")
          }
        })
        return stopReporting
      })
      dependsOn.permissions.initialize(
        linux?.requests ?? {
          screenCapture: options.requestScreenCaptureAccess ?? requestScreenCaptureAccess,
          accessibility: options.requestAccessibilityAccess ?? requestAccessibilityAccess,
          fullDiskAccess: options.requestFullDiskAccess ?? requestFullDiskAccess,
        },
        linux?.checks ?? {
          screenCapture: options.checkScreenCaptureAccess ?? checkScreenCaptureAccess,
          accessibility: options.checkAccessibilityAccess ?? checkAccessibilityAccess,
          fullDiskAccess: options.checkFullDiskAccess ?? checkFullDiskAccess,
        },
        isLinux ? (backend === "wayland" ? "automatic" : "guided") : options.permissionMode,
        linux ? { linked: backend === "wayland" ? [["screenCapture", "accessibility"]] : [], refreshOnRead: true } : {},
      )
      if (linux) effect(() => linux.onAccessChanged(() => { void dependsOn.permissions.refreshAfterChange() }))
      on("stop", () => linux?.close())
      return linux
    },
  })

  try {
    await start(hostContainer)
    await start(activeContainer)
  } catch (error) {
    try { await dispose(hostContainer) }
    catch (cleanupError) { throw new AggregateError([error, cleanupError], "Daemon startup and cleanup failed", { cause: error }) }
    throw error
  }

  return {
    hostContainer,
    activeContainer,
    get address() { const h = peek(hostContainer, health); return h.kind === "resolved" ? h.value.address : latestAddress },
    get peers() { const p = peek(hostContainer, peers); return p.kind === "resolved" ? p.value : latestPeers! },
    get terminals() { const c = peek(hostContainer, control); return (c.kind === "resolved" ? c.value : latestControl!).terminals },
    get central() { const c = peek(hostContainer, control); return (c.kind === "resolved" ? c.value : latestControl!).central },
    get registrations() { const c = peek(hostContainer, control); return (c.kind === "resolved" ? c.value : latestControl!).registrations },
    /** Completes after discovery and all native/server resources have closed. */
    closed,
    close,
  }
}

function watchLinuxDesktopAccess(listener: () => void): () => void {
  let stopped = false
  let seen = 0
  const run = async () => {
    while (!stopped) {
      const generation = await waitLinuxDesktopAccessChange(seen)
      if (stopped || generation === null) return
      seen = generation
      listener()
    }
  }
  void run().catch(error => {
    if (stopped) return
    console.error("Linux desktop permission watch failed:", error instanceof Error ? error.message : error)
  })
  return () => { stopped = true }
}
