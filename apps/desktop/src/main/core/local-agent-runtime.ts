import { stat } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { startDaemon } from "@deskfleet/daemon"
import { DaemonClient } from "@deskfleet/daemon/control-client"
import { daemonDiscoveryPath } from "@deskfleet/daemon/control-discovery"
import type { LocalAgentRegistrations, LocalAgentRuntime } from "./local-agent-controller.ts"
import type { DesktopPermissionsState } from "@deskfleet/client/local-agent"
import type { ActiveDesktopController, ShutdownParams } from "@deskfleet/protocol/control"
import { desktopCentralTransport } from "./central-transport.ts"

export interface HostedDaemon {
  /** Settles after discovery and all native/server resources have closed. */
  readonly closed: Promise<void>
  close(): Promise<void>
  readonly registrations?: LocalAgentRegistrations
}

export interface LocalAgentRuntimeOptions {
  directory: string
  workspaceDirectory?: string
  auvPath?: string
  /** Invoked when an external control client requests `shutdown` on the hosted daemon. */
  onExternalShutdown?: (params: ShutdownParams) => void
  /** Starts the daemon library in this process; tests inject a deterministic host. */
  start?: (directory: string, onShutdownRequested?: (params: ShutdownParams) => void) => Promise<HostedDaemon>
}

/** Hosts the daemon library in the app process: it outlives windows, not the app. */
export function createLocalAgentRuntime(options: LocalAgentRuntimeOptions): LocalAgentRuntime {
  // The daemon preserves startup Portal authorization on Wayland; guided mode
  // applies to the macOS welcome flow.
  const start = options.start ?? ((directory, onShutdownRequested) => startDaemon(0, {
    controlDirectory: directory,
    permissionMode: "guided",
    centralTransport: desktopCentralTransport,
    ...(onShutdownRequested ? { onShutdownRequested } : {}),
    ...(options.auvPath ? { auvPath: options.auvPath } : {}),
    ...(options.workspaceDirectory ? { workspaceDirectory: options.workspaceDirectory } : {}),
  }))
  let hosted: HostedDaemon | undefined
  let internallyStoppedHosted: HostedDaemon | undefined
  return {
    get registrations() { return hosted?.registrations },
    async connect(onDisconnect, onPermissionsChanged, onDesktopControllersChanged = () => {}, onDesktopViewersChanged = () => {}) {
      let permissions: DesktopPermissionsState | undefined
      let permissionsRevision = 0
      let controllers: ActiveDesktopController[] = []
      let controllerEvent = false
      let activeDesktopViewers = 0
      let receivedDesktopViewersEvent = false
      const client = await DaemonClient.connect(event => {
        if (event.kind === "desktopControllersChanged") {
          controllers = event.controllers
          controllerEvent = true
          onDesktopControllersChanged(controllers)
          return
        }
        if (event.kind === "desktopViewersChanged") {
          receivedDesktopViewersEvent = true
          activeDesktopViewers = event.active
          onDesktopViewersChanged(activeDesktopViewers)
          return
        }
        if (event.kind !== "desktopPermissionsChanged") return
        permissions = event.permissions
        permissionsRevision += 1
        onPermissionsChanged(permissions)
      }, error => {
        onDesktopViewersChanged(0)
        onDisconnect(error)
      }, options.directory)
      if (!controllerEvent) controllers = client.info?.desktopControllers ?? []
      if (!receivedDesktopViewersEvent) activeDesktopViewers = client.info!.activeDesktopViewers ?? 0
      return {
        get closed() { return client.closed },
        get activeDesktopViewers() { return activeDesktopViewers },
        // Events can arrive alongside hello, before connect() resolves.
        get desktopPermissions() {
          return permissions ?? {
            ...(client.info!.linuxDesktopBackend !== undefined ? { linuxDesktopBackend: client.info!.linuxDesktopBackend } : {}),
            fullDiskAccessPermission: client.info!.fullDiskAccessPermission,
            screenCapturePermission: client.info!.screenCapturePermission,
            accessibilityPermission: client.info!.accessibilityPermission,
          }
        },
        get desktopControllers() { return controllers },
        refreshPermissions: async () => {
          const revision = permissionsRevision
          const result = await client.call("permissionsRefresh", {})
          if (revision === permissionsRevision) permissions = result
          return permissions!
        },
        requestPermission: async permission => {
          const revision = permissionsRevision
          const result = await client.call("permissionRequest", { permission })
          if (revision === permissionsRevision) permissions = result
          return permissions!
        },
        shutdown: async () => {
          const currentHosted = hosted
          if (currentHosted) internallyStoppedHosted = currentHosted
          try {
            await client.call("shutdown", {})
          } catch (error) {
            if (internallyStoppedHosted === currentHosted) internallyStoppedHosted = undefined
            throw error
          }
        },
        disconnectDesktop: () => client.call("desktopDisconnect", {}),
        close: () => {
          activeDesktopViewers = 0
          onDesktopViewersChanged(0)
          client.close()
        },
      }
    },
    async start() {
      let startedDaemon: HostedDaemon | undefined
      const onShutdownRequested = options.onExternalShutdown
        ? (params: ShutdownParams) => {
          if (startedDaemon && internallyStoppedHosted === startedDaemon) return
          options.onExternalShutdown?.(params)
        }
        : undefined
      const daemon = await (onShutdownRequested ? start(options.directory, onShutdownRequested) : start(options.directory))
      startedDaemon = daemon
      hosted = daemon
      // A remote shutdown request also closes the hosted daemon.
      void daemon.closed.catch(() => {}).finally(() => {
        if (hosted === daemon) hosted = undefined
        if (internallyStoppedHosted === daemon) internallyStoppedHosted = undefined
      })
    },
    async waitForShutdown() {
      if (hosted) { await hosted.closed; return }
      // A separately running daemon, such as the headless executable, removes its discovery on exit.
      const deadline = Date.now() + 15_000
      for (;;) {
        try { await stat(daemonDiscoveryPath(options.directory)) }
        catch (error) {
          if (error instanceof Error && "code" in error && error.code === "ENOENT") return
          throw error
        }
        if (Date.now() >= deadline) throw new Error("Local Agent is still shutting down")
        await delay(100)
      }
    },
    async close() {
      await hosted?.close()
    },
  }
}
