import { join } from "node:path"
import { hostname } from "node:os"
import type { RunningAgentSession } from "../agent/sessions.ts"
import type { CentralClient } from "../central/client.ts"
import type { CatalogSnapshot } from "@deskfleet/protocol/catalog"
import type { ActiveDesktopController } from "@deskfleet/protocol/control"
import { centralUrl, type CentralStatus, type EnrollmentTarget, type HostCentralStatus, type MachineEnrollment, type PreparedEnrollment } from "@deskfleet/protocol/central"
import { loadMachineRegistrations, newMachineDirectory, registrationKey, saveMachineRegistrations, type MachineRegistration } from "./directory.ts"
import { createMachineContainer, type MachineContainer, type MachineOptions } from "../core/machine-container.ts"

export type { MachineOptions }

type Machine = MachineContainer

export interface HostedRunningSession extends RunningAgentSession {
  serverUrl: string
  teamId: string
  machineId: string
  workspaceName?: string
}

/** One host owns independent Team execution contexts and one stable enrollment identity. */
export class MachineRuntime {
  readonly #directory: string
  readonly #options: MachineOptions
  readonly #machines = new Map<string, { registration: MachineRegistration; machine: Machine }>()
  readonly #preparing = new Map<string, Promise<PreparedEnrollment>>()
  #initial: { directory: string; machine: Machine } | undefined
  #identityToken: string | undefined
  #changes: Promise<unknown> = Promise.resolve()
  readonly #desktopViewerListeners = new Set<(active: number) => void>()
  #lastDesktopViewers = 0
  #stopping: Promise<void> | undefined
  #closing: Promise<void> | undefined
  readonly #controllerListeners = new Set<() => void>()

  constructor(directory: string, options: MachineOptions) {
    this.#directory = directory
    this.#options = {
      ...options,
      peerUpdates: current => this.#all().map(machine => machine.providerUpdates).filter(updates => updates !== current),
      desktopViewersChanged: () => this.#notifyDesktopViewers(),
      onDesktopControllersChanged: () => {
        for (const listener of this.#controllerListeners) {
          try { listener() }
          catch (error) { console.error("Desktop controller change listener failed", error) }
        }
      },
    }
  }

  activeDesktopViewers(): number {
    let active = 0
    for (const machine of this.#all()) active += machine.activeDesktopViewers()
    return active
  }

  onDesktopViewersChanged(listener: (active: number) => void): () => void {
    this.#desktopViewerListeners.add(listener)
    return () => { this.#desktopViewerListeners.delete(listener) }
  }

  #notifyDesktopViewers(): void {
    const active = this.activeDesktopViewers()
    if (active === this.#lastDesktopViewers) return
    this.#lastDesktopViewers = active
    for (const listener of [...this.#desktopViewerListeners]) {
      try { listener(active) }
      catch (error) { console.error("Desktop viewer listener failed", error) }
    }
  }

  activeDesktopControllers(): ActiveDesktopController[] {
    return this.#all().flatMap(machine => machine.central.activeDesktopControllers())
  }

  /** Emergency stop all remote desktop peers across every registration on this host. */
  async disconnectDesktop(): Promise<number> {
    const results = await Promise.allSettled(this.#all().map(machine => machine.central.disconnectDesktop()))
    let disconnected = 0
    const failures: unknown[] = []
    for (const result of results) {
      if (result.status === "fulfilled") disconnected += result.value
      else failures.push(result.reason)
    }
    if (failures.length) console.error("Failed to close every remote desktop peer", new AggregateError(failures))
    return disconnected
  }

  onDesktopControllersChanged(listener: () => void): () => void {
    this.#controllerListeners.add(listener)
    return () => { this.#controllerListeners.delete(listener) }
  }

  async #open(directory: string, options: MachineOptions & { serverUrl?: string; teamId?: string }): Promise<Machine> {
    const machine = createMachineContainer(directory, this.#directory, options)
    await machine.start()
    return machine
  }

  /** Direct resource access for in-process fixtures; authenticated routing always names a Team. */
  get current(): Machine {
    const machine = this.#initial?.machine ?? this.#machines.values().next().value?.machine
    if (!machine) throw new Error("Machine service is not ready")
    return machine
  }

  /** Host desktop Open With resolves directories from this catalog without a Central Team. */
  async listCatalog(): Promise<Pick<CatalogSnapshot, "machineId" | "workspaces" | "sessions">> {
    const actor = { kind: "user" as const, userId: "desktop-host", deviceId: "local" }
    return this.current.operations.handle("catalogList", {}, actor) as Promise<CatalogSnapshot>
  }

  /** The caller owns discovery before opening catalogs or migrating the registration index. */
  async init(): Promise<void> {
    const saved = await loadMachineRegistrations(this.#directory)
    this.#identityToken = saved.identityToken
    try {
      for (const registration of saved.registrations) {
        const machine = await this.#open(join(this.#directory, registration.directory), {
          ...this.#options,
          serverUrl: registration.serverUrl,
          teamId: registration.teamId,
          terminals: this.#machines.size ? undefined : this.#options.terminals,
        })
        const status = machine.central.status()
        if (status.configured && (status.serverUrl !== registration.serverUrl || status.teamId !== registration.teamId)) {
          await machine.close()
          throw new Error("Machine registration does not match its catalog credential")
        }
        this.#machines.set(registrationKey(registration), { registration, machine })
      }
      if (!this.#machines.size) this.#initial = {
        directory: saved.initialDirectory,
        machine: await this.#open(join(this.#directory, saved.initialDirectory), this.#options),
      }
    } catch (error) { await this.close(); throw error }
  }

  status(): HostCentralStatus {
    return { machineName: hostname(), registrations: [...this.#machines.values()].map(({ registration, machine }) => this.#status(registration, machine)) }
  }

  #status(registration: MachineRegistration, machine: Machine): CentralStatus {
    return { ...machine.central.status(), serverUrl: registration.serverUrl, teamId: registration.teamId }
  }

  forTeam(target: EnrollmentTarget): Machine {
    const entry = this.#machines.get(registrationKey(target))
    if (!entry) throw new Error("Prepare this Team's machine registration first")
    return entry.machine
  }

  forLocalChannel(teamId: string, machineId: string): CentralClient {
    const matches = [...this.#machines.values()].filter(({ registration, machine }) => registration.teamId === teamId && machine.central.status().machineId === machineId)
    if (matches.length !== 1) throw new Error("Local channel machine registration was not found")
    return matches[0]!.machine.central
  }

  prepareEnrollment(value: EnrollmentTarget): Promise<PreparedEnrollment> {
    if (this.#stopping) return Promise.reject(new Error("Machine service is stopping"))
    if (!this.#identityToken) return Promise.reject(new Error("Machine service is not ready"))
    const target = { serverUrl: centralUrl(value.serverUrl), teamId: value.teamId }
    if (!target.teamId) return Promise.reject(new Error("A Team is required for enrollment"))
    const key = registrationKey(target), pending = this.#preparing.get(key)
    if (pending) return pending
    const preparing = this.#changes.then(async () => {
      const existing = this.#machines.get(key)
      if (existing) return { ...this.#status(existing.registration, existing.machine), identityToken: this.#identityToken! }
      const directory = this.#initial?.directory ?? await newMachineDirectory(this.#directory)
      const machine = this.#initial?.machine ?? await this.#open(join(this.#directory, directory), {
        ...this.#options, serverUrl: target.serverUrl, teamId: target.teamId, terminals: undefined,
      })
      const registration = { ...target, directory }
      try {
        await saveMachineRegistrations(this.#directory, [...this.#machines.values()].map(entry => entry.registration).concat(registration))
      } catch (error) {
        if (machine !== this.#initial?.machine) await machine.close()
        throw error
      }
      this.#machines.set(key, { registration, machine })
      this.#initial = undefined
      return { ...this.#status(registration, machine), identityToken: this.#identityToken! }
    }).finally(() => { this.#preparing.delete(key) })
    this.#changes = preparing.catch(() => {})
    this.#preparing.set(key, preparing)
    return preparing
  }

  enroll(value: MachineEnrollment): Promise<CentralStatus> {
    if (this.#stopping) return Promise.reject(new Error("Machine service is stopping"))
    const enrolling = this.#changes.then(async () => {
      const machine = this.forTeam(value)
      if (machine.central.status().identity.originId !== value.originId) throw new Error("Enrollment targets another catalog origin")
      const serverUrl = centralUrl(value.serverUrl)
      for (const { registration, machine: other } of this.#machines.values()) {
        const status = other.central.status()
        if (registration.serverUrl === serverUrl && status.machineId && status.machineId !== value.machineId) {
          throw new Error("Team registration must retain this host's machine identity")
        }
      }
      return machine.central.enroll({ ...value, serverUrl })
    })
    this.#changes = enrolling.catch(() => {})
    return enrolling
  }

  desktopCapabilitiesChanged(): void {
    for (const machine of this.#all()) machine.central.desktopCapabilitiesChanged()
  }

  async runningSessions(): Promise<HostedRunningSession[]> {
    const results: HostedRunningSession[] = []
    for (const { registration, machine } of this.#machines.values()) {
      const status = machine.central.status()
      if (!status.configured || status.revoked || !status.machineId) continue
      const running = await machine.agents.runningSessions()
      if (!running.length) continue
      const workspaces = new Map((await machine.catalog.native.snapshot()).workspaces.map(w => [w.id, w.name]))
      for (const session of running) {
        results.push({
          ...session,
          serverUrl: registration.serverUrl,
          teamId: registration.teamId,
          machineId: status.machineId,
          workspaceName: session.workspaceId ? workspaces.get(session.workspaceId) : undefined,
        })
      }
    }
    return results
  }

  async interruptRunningSessions(
    filter: (registration: { serverUrl: string; teamId: string; machineId: string }) => boolean,
    continuePrompt?: string,
  ): Promise<void> {
    for (const { registration, machine } of this.#machines.values()) {
      const status = machine.central.status()
      if (status.configured && !status.revoked && status.machineId
        && filter({ serverUrl: registration.serverUrl, teamId: registration.teamId, machineId: status.machineId })) {
        await machine.agents.interruptRunningSessions(continuePrompt)
      }
    }
  }

  /** Restart runtime containers across all registrations while keeping durable storage open. */
  async restartRuntimes(): Promise<void> {
    if (this.#stopping) throw new Error("Machine service is stopping")
    await this.#changes
    const results = await Promise.allSettled(this.#all().map(machine => machine.restartRuntime()))
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, "Failed to restart machine runtimes")
  }

  #all(): Machine[] {
    return [...this.#machines.values()].map(entry => entry.machine).concat(this.#initial ? [this.#initial.machine] : [])
  }

  async #finish(action: "stop" | "close"): Promise<void> {
    const results = await Promise.allSettled(this.#all().map(machine => machine[action]()))
    const failures = results.flatMap(result => result.status === "rejected" ? [result.reason] : [])
    if (failures.length) throw new AggregateError(failures, `Failed to ${action} machine registrations`)
  }

  stop(): Promise<void> {
    return this.#stopping ??= (async () => {
      await this.#changes
      await this.#finish("stop")
    })()
  }

  close(): Promise<void> {
    return this.#closing ??= (async () => {
      try { await this.stop() }
      finally { await this.#finish("close") }
    })()
  }
}
