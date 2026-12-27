import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { LocalAgentState, DesktopPermissionKind, DesktopPermissionsState } from "@deskfleet/client/local-agent"
import type { CatalogSnapshot } from "@deskfleet/protocol/catalog"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import type { HostedRunningSession } from "@deskfleet/daemon"

export interface LocalAgentRegistrations {
  runningSessions(): Promise<HostedRunningSession[]>
  interruptRunningSessions(
    filter: (registration: { serverUrl: string; teamId: string; machineId: string }) => boolean,
    continuePrompt?: string,
  ): Promise<void>
  /** Live local catalog for accountless Open With; absent when only session helpers are mocked. */
  listCatalog?(): Promise<Pick<CatalogSnapshot, "machineId" | "workspaces" | "sessions">>
}

export interface LocalAgentConnection {
  readonly closed: boolean
  /** Non-preview remote desktop viewers currently streaming from this host. */
  readonly activeDesktopViewers?: number
  readonly desktopPermissions: DesktopPermissionsState
  readonly desktopControllers: ActiveDesktopController[]
  refreshPermissions(): Promise<DesktopPermissionsState>
  requestPermission(permission: DesktopPermissionKind): Promise<DesktopPermissionsState>
  shutdown(): Promise<void>
  /** Emergency stop: close every remote desktop peer before locking the local screen. */
  disconnectDesktop(): Promise<number>
  close(): void
}

export interface LocalAgentRuntime {
  readonly registrations?: LocalAgentRegistrations
  connect(
    onDisconnect: (error: Error) => void,
    onPermissionsChanged: (permissions: DesktopPermissionsState) => void,
    onDesktopControllersChanged?: (controllers: ActiveDesktopController[]) => void,
    onDesktopViewersChanged?: (active: number) => void,
  ): Promise<LocalAgentConnection>
  /** Starts the daemon in this process; it is ready to accept connections once this resolves. */
  start(): Promise<void>
  waitForShutdown(): Promise<void>
  /** Stops a daemon this process started; a separately running daemon is left alone. */
  close(): Promise<void>
}

function unavailable(error: unknown): boolean {
  return error instanceof Error && "code" in error
    && (error.code === "ENOENT" || error.code === "ECONNREFUSED")
}

const clearedPermissions = { linuxDesktopBackend: undefined, fullDiskAccessPermission: undefined, screenCapturePermission: undefined, accessibilityPermission: undefined }

/** The preference owns explicit start/stop actions; quitting the app stops the daemon it hosts. */
export class LocalAgentController {
  readonly #path: string
  readonly #runtime: LocalAgentRuntime
  readonly #emit: (state: LocalAgentState) => void
  readonly #onDesktopViewersChanged: (active: number) => void
  #state: LocalAgentState = { enabled: true, status: "stopped" }
  #connection: LocalAgentConnection | undefined
  #operation: Promise<LocalAgentState> | undefined
  #desktopControllers: ActiveDesktopController[] = []
  readonly #controllerListeners = new Set<(controllers: ActiveDesktopController[]) => void>()

  constructor(
    path: string,
    runtime: LocalAgentRuntime,
    emit: (state: LocalAgentState) => void = () => {},
    onDesktopViewersChanged: (active: number) => void = () => {},
  ) {
    this.#path = path
    this.#runtime = runtime
    this.#emit = emit
    this.#onDesktopViewersChanged = onDesktopViewersChanged
  }

  get state(): LocalAgentState { return { ...this.#state } }
  get registrations(): LocalAgentRegistrations | undefined { return this.#runtime.registrations }
  get desktopControllers(): ActiveDesktopController[] { return this.#desktopControllers.map(controller => ({ ...controller })) }

  /** Emergency stop: close every remote desktop peer through the live local daemon connection. */
  async disconnectDesktop(): Promise<number> {
    const connection = this.#connection
    if (!connection || connection.closed) return 0
    return connection.disconnectDesktop()
  }

  onDesktopControllersChanged(listener: (controllers: ActiveDesktopController[]) => void): () => void {
    this.#controllerListeners.add(listener)
    return () => { this.#controllerListeners.delete(listener) }
  }

  async initialize(options: { start?: boolean } = {}): Promise<LocalAgentState> {
    try {
      try {
        const stored: unknown = JSON.parse(await readFile(this.#path, "utf8"))
        if (!stored || typeof stored !== "object" || !("localAgentEnabled" in stored)
          || typeof stored.localAgentEnabled !== "boolean") throw new Error("Invalid desktop settings")
        this.#state.enabled = stored.localAgentEnabled
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error
      }
      if (options.start === false) return this.state
      // An external daemon is not stopped just because this client launches
      // with auto-start disabled. Explicitly switching off requests shutdown.
      if (this.#state.enabled) await this.#start()
      else {
        this.#connection = await this.#connectIfRunning()
        this.#update({ status: this.#connection ? "running" : "stopped", ...(this.#connection?.desktopPermissions ?? clearedPermissions) })
      }
    } catch (error) { this.#failed(error) }
    return this.state
  }

  /** Start or reconnect the local Agent without changing the saved preference. */
  startIfEnabled(): Promise<LocalAgentState> {
    if (this.#operation) return this.#operation
    this.#operation = (async () => {
      try {
        if (this.#state.enabled) await this.#start()
        else {
          this.#connection = await this.#connectIfRunning()
          this.#update({ status: this.#connection ? "running" : "stopped", ...(this.#connection?.desktopPermissions ?? clearedPermissions) })
        }
      } catch (error) { this.#failed(error) }
      return this.state
    })().finally(() => { this.#operation = undefined })
    return this.#operation
  }

  async refreshPermissions(): Promise<DesktopPermissionsState> {
    const connection = await this.#permissionConnection()
    const permissions = await connection.refreshPermissions()
    if (this.#connection === connection && !connection.closed && this.#state.status === "running") this.#update(permissions)
    return permissions
  }

  async requestPermission(permission: DesktopPermissionKind): Promise<DesktopPermissionsState> {
    const connection = await this.#permissionConnection()
    const permissions = await connection.requestPermission(permission)
    if (this.#connection === connection && !connection.closed && this.#state.status === "running") this.#update(permissions)
    return permissions
  }

  async #permissionConnection(): Promise<LocalAgentConnection> {
    if (!this.#connection || this.#connection.closed) await this.startIfEnabled()
    if (!this.#connection || this.#connection.closed) throw new Error(this.#state.error ?? "Local Agent is disabled")
    return this.#connection
  }

  setEnabled(enabled: boolean): Promise<LocalAgentState> {
    if (this.#operation) return Promise.reject(new Error("Local Agent is changing state"))
    this.#operation = (async () => {
      try {
        await mkdir(dirname(this.#path), { recursive: true })
        const temporary = `${this.#path}.tmp`
        await writeFile(temporary, JSON.stringify({ localAgentEnabled: enabled }, null, 2) + "\n", { mode: 0o600 })
        await rename(temporary, this.#path)
        this.#update({ enabled })
        if (enabled) await this.#start()
        else await this.#stop()
      } catch (error) { this.#failed(error) }
      return this.state
    })().finally(() => { this.#operation = undefined })
    return this.#operation
  }

  detach(): void {
    const connection = this.#connection
    this.#connection = undefined
    if (connection) this.#onDesktopViewersChanged(0)
    connection?.close()
    this.#setDesktopControllers([])
  }

  /** Called when the app quits, after its windows have closed. */
  async close(): Promise<void> {
    this.detach()
    await this.#runtime.close()
  }

  #update(change: Partial<LocalAgentState>): void {
    this.#state = { ...this.#state, error: undefined, ...change }
    this.#emit(this.state)
  }

  #failed(error: unknown): void {
    this.#onDesktopViewersChanged(0)
    this.#setDesktopControllers([])
    this.#update({ status: "error", error: error instanceof Error ? error.message : String(error), ...clearedPermissions })
  }

  #setDesktopControllers(controllers: ActiveDesktopController[] = []): void {
    const next = controllers.map(controller => ({ ...controller }))
    if (JSON.stringify(next) === JSON.stringify(this.#desktopControllers)) return
    this.#desktopControllers = next
    for (const listener of this.#controllerListeners) {
      try { listener(this.desktopControllers) }
      catch (error) { console.error("Desktop controller listener failed", error) }
    }
  }

  async #connectIfRunning(): Promise<LocalAgentConnection | undefined> {
    if (this.#connection && !this.#connection.closed) return this.#connection
    try {
      let connection: LocalAgentConnection | undefined
      connection = await this.#runtime.connect(error => {
        if (!connection) return
        if (this.#connection !== connection) return
        this.#connection = undefined
        this.#onDesktopViewersChanged(0)
        if (this.#state.status !== "stopping") this.#failed(error)
      }, permissions => {
        if (!connection || this.#connection !== connection || this.#state.status !== "running") return
        this.#update(permissions)
      }, controllers => {
        if (!connection || this.#connection !== connection) return
        this.#setDesktopControllers(controllers)
      }, active => {
        if (connection && this.#connection === connection) this.#onDesktopViewersChanged(active)
      })
      this.#setDesktopControllers(connection.desktopControllers ?? [])
      this.#onDesktopViewersChanged(connection.activeDesktopViewers ?? 0)
      return connection
    } catch (error) {
      if (unavailable(error)) return undefined
      throw error
    }
  }

  async #start(): Promise<void> {
    this.#update({ status: "starting", ...clearedPermissions })
    this.#connection = await this.#connectIfRunning()
    if (!this.#connection) {
      await this.#runtime.start()
      this.#connection = await this.#connectIfRunning()
      if (!this.#connection) throw new Error("Local Agent did not become ready")
    }
    this.#update({ status: "running", ...this.#connection.desktopPermissions })
  }

  async #stop(): Promise<void> {
    this.#setDesktopControllers([])
    this.#update({ status: "stopping", ...clearedPermissions })
    this.#connection = await this.#connectIfRunning()
    if (this.#connection) {
      await this.#connection.shutdown()
      await this.#runtime.waitForShutdown()
      this.detach()
    }
    this.#onDesktopViewersChanged(0)
    this.#update({ status: "stopped", ...clearedPermissions })
  }
}
