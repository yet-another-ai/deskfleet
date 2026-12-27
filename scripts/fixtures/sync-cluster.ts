import { randomUUID } from "node:crypto"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { AgentInput, AgentTurn } from "../../packages/protocol/src/agent.ts"
import { startDaemon } from "../../apps/daemon/src/daemon.ts"
import type { AgentSessionSummary } from "../../packages/client/src/central.ts"
import type { CentralTransport } from "../../packages/client/src/central-transport.ts"
import type { CatalogSnapshot } from "../../packages/client/src/catalog.ts"
import { HttpCentralClient } from "../../packages/client/src/http-central.ts"
import { RegistrationSync, type SyncObservation } from "../../packages/client/src/registration-sync.ts"
import { BackendAgent } from "./backend-agent.ts"
import { until } from "./backend-peer.ts"
import { startBackendFixture } from "./backend-server.ts"

interface Exchange {
  path: string
  method?: string
  history?: { sessionId: string; count: number }[]
  sent: number
  received: number
  ok: boolean
}

/** Count actual entity bodies at the host transport boundary. Never retain payloads or credentials. */
export class SyncLink implements CentralTransport {
  target: string
  exchanges: Exchange[] = []
  rtt = 0
  constructor(target: string) { this.target = target }

  socket = (url: string) => new WebSocket(this.target.replace(/^http/, "ws") + new URL(url).pathname)

  fetch: typeof fetch = (input, init) => this.send(input, init)

  protected send: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const request = new Request(input, init)
    const body = await request.text()
    const row: Exchange = {
      path: url.pathname + url.search,
      method: url.pathname.endsWith("/rpc") && body ? JSON.parse(body).method : undefined,
      sent: Buffer.byteLength(body), received: 0, ok: false,
    }
    if (row.path.startsWith("/api/daemon/history")) {
      const parsed = JSON.parse(body)
      row.history = (Array.isArray(parsed) ? parsed : [parsed]).map(page => ({
        sessionId: page.sessionId, count: page.events.length,
      }))
    }
    this.exchanges.push(row)
    const rtt = this.rtt
    const options = { signal: request.signal }
    if (rtt) await delay(rtt / 2, undefined, options)
    const response = await fetch(this.target + row.path, {
      ...options, method: request.method, headers: request.headers, redirect: request.redirect, body: body || undefined,
    })
    row.received = (await response.clone().arrayBuffer()).byteLength
    if (rtt) await delay(rtt / 2, undefined, options)
    row.ok = response.ok
    return response
  }
}

function replica(api: HttpCentralClient, link: SyncLink, team: string, owner: string) {
  const observations: SyncObservation[] = []
  const reader = new RegistrationSync(
    (team, id, position) => api.syncChanges(team, id, position),
    () => owner,
    sample => { observations.push(sample) },
  )
  const summaries = new Map<string, AgentSessionSummary>()
  const catalogs = new Map<string, CatalogSnapshot>()
  const seen = new Map<string, number>()
  const state = { connected: false, copies: 1 }
  api.onEvent(event => {
    if (event.type === "connection") state.connected = event.connected
    if (event.type === "catalogChanged" && event.teamId === team) {
      for (let i = 0; i < state.copies; i++) reader.hint(team, event.machineId)
    }
  })
  function watch(machine: string) {
    reader.watch(team, machine, async batch => {
      const catalog = batch.inventoryChanged ? await api.catalog(team, machine) : undefined
      const rows = batch.inventoryChanged ? await api.sessions(team, machine) :
        (await Promise.all(batch.sessionIds.map(id => api.sessions(team, machine, id)))).flat()
      if (!batch.valid()) return
      if (catalog) {
        catalogs.set(machine, catalog.snapshot)
        for (const key of summaries.keys()) if (key.startsWith(machine + "/")) summaries.delete(key)
      }
      for (const row of rows) {
        summaries.set(machine + "/" + row.session.id, row)
        if (!seen.has(row.session.title)) seen.set(row.session.title, performance.now())
      }
    })
  }
  return { api, link, reader, summaries, catalogs, seen, state, watch, observations }
}

export type SyncCluster = Awaited<ReturnType<typeof startSyncCluster>>
export type SyncMachine = Awaited<ReturnType<SyncCluster["addMachine"]>>

export async function seedTurn(machine: SyncMachine, text: string, state: "running" | "completed" = "completed") {
  const { sessionId } = machine
  const { journal } = machine.registration().agents
  const snapshot = await journal.runtime(sessionId)
  const now = new Date().toISOString()
  const input: AgentInput = {
    id: await journal.id(), sessionId, submissionCommandId: await journal.id(), author: journal.actor(),
    content: [{ type: "text", text }],
    acceptedSeq: String(BigInt(snapshot.session.lastEventSeq) + 1n),
    state: "delivered", requestedDelivery: "backlog", createdAt: now,
  }
  const turn: AgentTurn = {
    id: await journal.id(), sessionId, initialInputId: input.id, dispatchCommandId: await journal.id(),
    state, runGeneration: 1, startedAt: now, ...(state === "completed" ? { endedAt: now } : {}),
  }
  for (const [commandId, method] of [[input.submissionCommandId, "_deskfleet/input/submit"], [turn.dispatchCommandId, "dispatch"]] as const) {
    await journal.commit(undefined, { command: {
      id: commandId, method, sessionId, operationId: randomUUID(), actor: input.author, params: {},
      isCanonical: true, status: "completed", receivedAt: now, completedAt: now,
    } })
  }
  const through = String(BigInt(input.acceptedSeq) + 1n)
  await journal.commit(snapshot, {
    session: {
      ...snapshot.session, lastMessageAt: now,
      ...(state === "completed" ? { lastCompletedSeq: through, lastReadSeq: through } : {}),
    },
    inputs: [input], turns: [turn],
    events: [journal.event(sessionId, "input", input), journal.event(sessionId, "turn", turn)],
  })
  return { turn, through }
}

/** Two distinct Actix processes advertise one public identity and share only PostgreSQL. */
export async function startSyncCluster(makeLink: (target: string) => SyncLink | Promise<SyncLink> = target => new SyncLink(target)) {
  const directory = await mkdtemp(join(tmpdir(), "deskfleet-sync-"))
  const nodes: Awaited<ReturnType<typeof startBackendFixture>>[] = []
  const daemons = new Set<Awaited<ReturnType<typeof startDaemon>>>()
  const clients: ReturnType<typeof replica>[] = []
  const machines: string[] = []
  let admin: HttpCentralClient | undefined
  let team = ""
  async function close() {
    for (const { reader, api } of clients) { reader.dispose(); await api.dispose() }
    await Promise.allSettled([...daemons].map(daemon => daemon.close()))
    if (admin) {
      for (const id of machines) await admin.removeMachine(team, id).catch(() => {})
      if (team) await admin.deleteTeam(team).catch(() => {})
      await admin.dispose()
    }
    await Promise.all(nodes.map(node => node.close()))
    await rm(directory, { recursive: true, force: true, maxRetries: 5 })
  }
  try {
    const first = await startBackendFixture()
    nodes.push(first)
    const serverUrl = first.backend
    const second = await startBackendFixture({ publicUrl: serverUrl })
    nodes.push(second)
    const login = await first.auth.login(serverUrl, { subject: "owner", name: "Sync", email: "sync@example.invalid" })
    const connect = (link: SyncLink) => new HttpCentralClient({
      account: { serverUrl, token: login.token }, persist: async () => {}, authorize: async () => {},
      fetch: link.fetch, socket: link.socket,
    })
    const control = connect(new SyncLink(second.backend))
    admin = control
    team = (await control.createTeam("Sync " + randomUUID())).id
    for (const node of [second, first]) {
      const link = await makeLink(node.backend)
      clients.push(replica(connect(link), link, team, login.user.id))
    }
    await until(() => clients.every(c => c.state.connected), Boolean, "authenticated client sockets")

    async function addMachine() {
      const index = machines.length
      const directoryPath = join(directory, "workspace-" + index)
      await mkdir(directoryPath)
      const link = await makeLink(serverUrl)
      const provider = new BackendAgent()
      async function launch() {
        const daemon = await startDaemon(0, {
          controlDirectory: join(directory, "daemon-" + index), agentProvider: provider, centralTransport: link,
          requestScreenCaptureAccess: async () => false, requestAccessibilityAccess: async () => null,
          requestFullDiskAccess: async () => null,
        })
        daemons.add(daemon)
        return daemon
      }
      let daemon = await launch()
      const scope = { serverUrl, teamId: team }
      const { identity, identityToken } = await daemon.registrations.prepareEnrollment(scope)
      const { machine: { id }, token } = await control.enrollHeadless(team, {
        name: "Sync " + index, identityToken, originId: identity.originId, localMachineId: identity.machineId,
      })
      machines.push(id)
      await daemon.registrations.enroll({ ...scope, machineId: id, token, originId: identity.originId })
      const registration = () => daemon.registrations.forTeam(scope)
      const ready = () => until(() => registration().central.status(), s => s.connected, "daemon registration")
      await ready()
      const workspace = await control.rpc(team, id, "workspaceCreate", { name: "Work " + index, directories: [{ path: directoryPath }] })
      const agent = await control.rpc(team, id, "providerCreate", { provider: { template: "codex", name: "Fixture", env: {} } })
      const create = (title: string) => control.rpc(team, id, "_deskfleet/session/create", {
        workspaceId: workspace.id, provider: agent.id, context: "directory", title, operationId: randomUUID(),
      })
      const { session } = await create("Initial " + index)
      for (const client of clients) client.watch(id)
      const key = id + "/" + session.id
      await until(() => clients.every(c => c.summaries.has(key)), Boolean, "initial projections")
      async function restart() {
        await daemon.close()
        daemons.delete(daemon)
        link.exchanges.length = 0
        daemon = await launch()
        await ready()
      }
      return { id, key, sessionId: session.id, create, link, registration, restart, directoryPath, provider }
    }
    return { nodes, clients, team, control, addMachine, close, token: login.token }
  } catch (error) {
    await close()
    throw error
  }
}
