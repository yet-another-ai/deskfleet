import { afterEach, expect, test, vi } from "vitest"
import type { CentralApi, CentralEvent, Machine } from "./central.ts"
import type { DeskfleetDesktopApi } from "./desktop-api.ts"
import { remoteMachineClient } from "./remote.ts"
import { HttpCentralClient } from "./http-central.ts"
import { centralRequestFailure } from "./request-diagnostics.ts"
import { reportingCentral } from "./reporting-central.ts"
import { setPeerTelemetrySink } from "./peer-telemetry.ts"
import type { LocalChannelEvent, LocalChannelsApi } from "./local-channels.ts"
const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose(); setPeerTelemetrySink(undefined); vi.useRealTimers() })
function fixture(host: Partial<DeskfleetDesktopApi> = {}, local = false, managedSync = false) {
  let listener!: (event: CentralEvent) => void
  const rpc = vi.fn<(...args: Parameters<CentralApi["rpc"]>) => Promise<unknown>>().mockResolvedValue({ result: true })
  const central = {
    onEvent: (value: typeof listener) => { listener = value; return () => {} },
    createPeer: vi.fn(async () => ({ peerId: "peer1", authorization: { expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, iceServers: [{ urls: ["turn:relay.example"], username: "user", credential: "temporary" }] })),
    closePeer: vi.fn(async () => {}), rpc,
    offerPeer: vi.fn(async () => ({ sdp: "answer" })),
    startPeer: vi.fn(async () => {}),
    sessions: vi.fn(async () => [{ session: { id: "1" }, turns: [] }] as never),
  } as unknown as CentralApi
  const machine: Machine = { id: "central7", teamId: "team2", name: "Remote", originId: "origin", localMachineId: "1", capabilities: {}, online: false }
  const remote = remoteMachineClient({ platform: "web", locale: "en-US", ...host } as DeskfleetDesktopApi, central, machine, { local, managedSync })
  disposers.push(remote.dispose)
  return { remote, central, rpc, machine, emit: (event: CentralEvent) => listener(event) }
}

function offerHttpFixture() {
  const f = fixture()
  const bodies: Promise<unknown>[] = []
  const fetch = vi.fn<typeof globalThis.fetch>(async input => {
    bodies.push((input as Request).clone().json())
    return new Response(JSON.stringify({ sdp: "answer" }), { headers: { "Content-Type": "application/json" } })
  })
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist: async () => {}, authorize: async () => {}, fetch })
  disposers.push(() => client.dispose())
  f.central.offerPeer = client.offerPeer.bind(client)
  return { ...f, fetch, bodies }
}

test("the managed reader owns invalidations and does not join a stale catalog request", async () => {
  const f = fixture({}, false, true)
  const changed = vi.fn()
  f.remote.api.catalog.onChanged(changed)
  f.central.catalog = vi.fn().mockResolvedValue({ snapshot: { machineId: "7", workspaces: [] } })
  const pending = f.remote.api.catalog.list()
  f.emit({ type: "catalogChanged", teamId: "team2", machineId: "central7", sessionId: "10" })
  f.remote.invalidateCatalog()
  await Promise.all([pending, f.remote.api.catalog.list()])
  expect(f.central.catalog).toHaveBeenCalledTimes(2)
  expect(changed).not.toHaveBeenCalled()
})

test("retained viewers request a compact snapshot when the daemon is offline", async () => {
  const f = fixture()
  const snapshot = { session: { id: "1" }, compact: true }
  f.central.session = vi.fn().mockResolvedValue({ snapshot })
  expect(await f.remote.api.agent.history!.snapshot("1")).toEqual(snapshot)
  expect(f.central.session).toHaveBeenCalledExactlyOnceWith("team2", "central7", "1", true)
  expect(f.rpc).not.toHaveBeenCalled()
})

test("offline viewers get the retained event watermark and the newer snapshot from one compact read", async () => {
  const f = fixture()
  const snapshot = { session: { id: "1", lastEventSeq: "1500" }, compact: true }
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ snapshot, lastEventSeq: "350", lastObservedAt: "2026-12-20T12:00:00Z" }))
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist: async () => {}, authorize: async () => {}, fetch })
  disposers.push(() => client.dispose())
  f.central.session = client.session.bind(client)
  await expect(f.remote.api.agent.history!.snapshotWithProgress!("1")).resolves.toMatchObject({ snapshot, lastEventSeq: "350" })
  expect(fetch).toHaveBeenCalledOnce()
  expect(fetch.mock.calls[0]![0]).toMatchObject({ url: "https://fleet.example/api/teams/team2/machines/central7/sessions/1?compact=true", method: "GET" })
  expect(f.rpc).not.toHaveBeenCalled()
})

test("a Session summary hint forwards only the affected ID to the selected registration", async () => {
  const f = fixture()
  await f.remote.api.agent.history!.list({ background: true, sessionId: "1" })
  expect(f.central.sessions).toHaveBeenCalledExactlyOnceWith("team2", "central7", "1")
  expect(f.rpc).not.toHaveBeenCalled()
})

test("automatic read acknowledgements and explicit mutations retain their triggers", async () => {
  const f = fixture()
  const failure = () => centralRequestFailure(new TypeError("fetch failed"), { method: "POST", path: "/api/teams/team2/machines/central7/rpc", elapsedMs: 10 })
  const read = failure(), mutation = failure()
  f.rpc.mockRejectedValueOnce(read).mockRejectedValueOnce(mutation)
  await expect(f.remote.api.agent.control!("_deskfleet/session/read", { sessionId: "1", operationId: "read-op", throughSeq: "42" })).rejects.toBe(read)
  await expect(f.remote.api.catalog.createWorkspace("Workspace", [{ path: "/tmp/project" }])).rejects.toBe(mutation)
  expect(read.diagnostics.trigger).toBe("background")
  expect(mutation.diagnostics.trigger).toBe("user")
})

test("workspace discovery uses the provider's Team and Machine without opening a peer", async () => {
  const f = fixture()
  const discovery = { supported: true, candidates: [{ name: "Project", path: "/code/project", source: "config.toml" }], warnings: [] }
  f.rpc.mockResolvedValueOnce(discovery)
  await expect(f.remote.api.providers.discoverWorkspaces("configured-agent")).resolves.toEqual(discovery)
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "providerDiscoverWorkspaces", { providerId: "configured-agent" })
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test("MCP discovery uses the provider's Team and Machine without opening a peer", async () => {
  const f = fixture()
  const discovery = { supported: true, candidates: [{ id: "candidate", name: "Docs", scope: "user", source: "config.toml", server: { name: "Docs", enabled: true, transport: "http", url: "https://example.com/mcp", headers: {} } }], warnings: [] }
  f.rpc.mockResolvedValueOnce(discovery)
  await expect(f.remote.api.providers.discoverMcpServers("configured-agent")).resolves.toEqual(discovery)
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "providerDiscoverMcpServers", { providerId: "configured-agent" })
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test("live catalog reads bypass a stale replica while ordinary browsing retains it", async () => {
  const f = fixture()
  const snapshot = { teamId: "team2", machineId: "central7", machineName: "Remote", sessionIds: [], sessions: [], workspaces: [] }
  f.central.catalog = vi.fn(async () => ({ machineId: "central7", snapshot, lastObservedAt: "2026-11-14T00:00:00Z" }))
  const live = { ...snapshot, machineName: "Daemon hostname", workspaces: [{ id: "1", name: "Created just now", worktrees: [{ id: "1", directories: [{ path: "/code/project" }] }] }] }
  f.rpc.mockResolvedValueOnce(live)
  await expect(f.remote.api.catalog.list()).resolves.toEqual(snapshot)
  await expect(f.remote.api.catalog.list({ live: true })).resolves.toEqual({ ...live, machineName: "Remote" })
  expect(f.central.catalog).toHaveBeenCalledExactlyOnceWith("team2", "central7")
  expect(f.central.rpc).toHaveBeenCalledExactlyOnceWith("team2", "central7", "catalogList", {})
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test.each(["terminal", "agent"] as const)("legacy %s offers omit media options from the HTTP request", async purpose => {
  const f = offerHttpFixture(), signaling = f.remote.api[purpose]
  const sdp = `v=0\r\na=x-test:${"x".repeat(2_048)}\r\n`
  await signaling.prepare!("local-session")
  expect(await signaling.offer({ sessionId: "local-session", sdp })).toEqual({ sdp: "answer" })
  expect(f.central.createPeer).toHaveBeenCalledWith("team2", "central7", purpose)
  expect(f.fetch).toHaveBeenCalledOnce()
  expect(f.fetch.mock.calls[0]![0]).toMatchObject({ url: "https://fleet.example/api/peers/peer1/offer", method: "POST" })
  expect(await f.bodies[0]).toEqual({ sdp })
})

test.each([
  { codec: "h264", audio: false },
  { codec: "h265", audio: true },
  { codec: "av1", audio: false },
] as const)("desktop offers send only codec=$codec and audio=$audio as HTTP options", async options => {
  const f = offerHttpFixture()
  await f.remote.api.desktop.prepare!("local-desktop")
  expect(await f.remote.api.desktop.offer({ sessionId: "local-desktop", sdp: "desktop-offer", ...options })).toEqual({ sdp: "answer" })
  expect(f.central.createPeer).toHaveBeenCalledWith("team2", "central7", "desktop")
  expect(f.fetch).toHaveBeenCalledOnce()
  expect(f.fetch.mock.calls[0]![0]).toMatchObject({ url: "https://fleet.example/api/peers/peer1/offer", method: "POST" })
  expect(await f.bodies[0]).toEqual({ sdp: "desktop-offer", options })
})

test("native desktop opens the adapter's authorized machine and outlives renderer signaling", async () => {
  const open = vi.fn(async () => {})
  const f = fixture({ platform: "linux", nativeDesktop: { open } })
  await f.remote.api.desktop.openNative!({ displayId: 4, control: true })
  expect(open).toHaveBeenCalledWith({ displayId: 4, control: true, target: { teamId: "team2", machineId: "central7" } })
  expect(f.central.createPeer).not.toHaveBeenCalled()
  f.remote.dispose()
  await expect(f.remote.api.desktop.openNative!({ displayId: 4, control: false })).rejects.toThrow("closed")
  expect(open).toHaveBeenCalledOnce()
})

test("desktop previews subscribe and acknowledge JPEGs through main without creating desktop peers", async () => {
  let deliver!: (event: LocalChannelEvent) => void
  const bridge: LocalChannelsApi = {
    open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent(listener) { deliver = listener; return () => {} },
  }
  const f = fixture({ platform: "win32", muxChannels: bridge })
  expect(f.remote.api.desktop.preview).toBeUndefined()
  f.remote.updateMachine({ ...f.machine, online: true, capabilities: {
    desktop: true, desktopPreview: "jpeg-v1", mux: "fixed4-v1", muxServer: "fixed4-v1",
  } })
  await f.remote.api.desktop.capabilities({ preview: true })
  expect(f.rpc).toHaveBeenCalledWith("team2", "central7", "capabilities", { preview: true })
  const frame = vi.fn(), failure = vi.fn()
  const stop = f.remote.api.desktop.preview!(4, frame, failure)
  await vi.waitFor(() => expect(bridge.send).toHaveBeenCalledOnce())
  const [request] = vi.mocked(bridge.open).mock.calls[0]!
  expect(request).toMatchObject({ teamId: "team2", machineId: "central7", purpose: "preview" })
  expect(bridge.send).toHaveBeenCalledWith(request.connectionId, JSON.stringify({ displayId: 4 }))
  const data = Uint8Array.of(255, 216, 255, 217)
  deliver({ connectionId: request.connectionId, kind: "message", data })
  expect(frame).toHaveBeenCalledWith(data)
  expect(bridge.send).toHaveBeenLastCalledWith(request.connectionId, "next")
  stop()
  expect(bridge.close).toHaveBeenCalledExactlyOnceWith(request.connectionId)
  expect(failure).not.toHaveBeenCalled()
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test("bounded desktop settings reach the authorized peer HTTP start without the local session ID", async () => {
  const f = offerHttpFixture()
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist: async () => {}, authorize: async () => {}, fetch: f.fetch })
  disposers.push(() => client.dispose())
  f.central.startPeer = client.startPeer.bind(client)
  const settings = { displayId: 4, fps: 1, bitrateBps: 150_000, maxWidth: 320, maxHeight: 180 }
  await f.remote.api.desktop.prepare!("preview")
  await f.remote.api.desktop.start({ sessionId: "preview", ...settings })
  expect(f.central.createPeer).toHaveBeenCalledWith("team2", "central7", "desktop")
  expect(f.fetch).toHaveBeenCalledOnce()
  expect(f.fetch.mock.calls[0]![0]).toMatchObject({ url: "https://fleet.example/api/peers/peer1/start", method: "POST" })
  expect(await f.bodies[0]).toEqual(settings)
})
test("initial audio delivery reaches the authorized peer HTTP start", async () => {
  const f = offerHttpFixture()
  const client = new HttpCentralClient({ account: { serverUrl: "https://fleet.example", token: "application-token" }, persist: async () => {}, authorize: async () => {}, fetch: f.fetch })
  disposers.push(() => client.dispose())
  f.central.startPeer = client.startPeer.bind(client)
  await f.remote.api.desktop.prepare!("desktop")
  await f.remote.api.desktop.start({ sessionId: "desktop", displayId: 4, audio: false, control: false })
  expect(await f.bodies[0]).toEqual({ displayId: 4, audio: false, control: false })
})
test("a refreshed machine reconciles missed presence without replacing its peer", async () => {
  const f = fixture()
  const changed = vi.fn()
  f.remote.api.catalog.onChanged(changed)
  await f.remote.api.agent.prepare!("retained-peer")
  f.emit({ type: "connection", connected: false })
  const updated = { ...f.machine, online: true, name: "Renamed remote", lastSeenAt: "2026-10-29T12:00:00Z" }
  f.central.machines = vi.fn(async () => [updated])
  f.remote.updateMachine(updated, true)
  expect(f.remote.api.agent.history!.available()).toBe(true)
  expect(await f.remote.api.desktop.target()).toMatchObject({ name: updated.name, online: true })
  expect(f.remote.api.target!.lastSeen).toBe(updated.lastSeenAt)
  expect(changed).toHaveBeenCalledOnce()
  f.remote.updateMachine({ ...updated })
  expect(changed).toHaveBeenCalledOnce()
  await f.remote.api.agent.offer({ sessionId: "retained-peer", sdp: "offer" })
  expect(f.central.offerPeer).toHaveBeenCalledWith("peer1", "offer", undefined)
  expect(f.central.closePeer).not.toHaveBeenCalled()
})

test("refreshing a retained local machine preserves its direct channels and locality", async () => {
  const bridge: LocalChannelsApi = { open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: () => () => {} }
  const f = fixture({ platform: "darwin", localChannels: bridge }, true)
  const agent = f.remote.api.agent.connectChannel!("agent"), terminal = f.remote.api.terminal.connectChannel!("terminal")
  await vi.waitFor(() => { expect(agent.readyState).toBe("open"); expect(terminal.readyState).toBe("open") })
  f.remote.updateMachine({ ...f.machine, online: true, name: "Renamed local", lastSeenAt: "2026-10-29T12:00:00Z" })
  expect(f.remote.api.agent.history!.available()).toBe(true)
  expect(f.remote.api.target?.local).toBe(true)
  expect(f.remote.api.agent.control!("_deskfleet/git/branches", { workspaceId: "1" })).toBeUndefined()
  expect(agent.readyState).toBe("open")
  expect(terminal.readyState).toBe("open")
  expect(bridge.close).not.toHaveBeenCalled()
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test("only an established local Session channel takes over startup reads during a control outage", async () => {
  const bridge: LocalChannelsApi = { open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: () => () => {} }
  const f = fixture({ platform: "linux", localChannels: bridge }, true)
  const { agent, terminal } = f.remote.api
  const control = agent.control!
  const channel = terminal.connectChannel!("terminal")
  const workspaceAgent = agent.connectChannel!("workspace-agent")
  await vi.waitFor(() => { expect(channel.readyState).toBe("open"); expect(workspaceAgent.readyState).toBe("open") })
  const session = { sessionId: "1", composer: true }
  await control("_deskfleet/session/configuration", session, "idle")
  await control("_deskfleet/session/configuration", session, "connecting")
  expect(f.rpc).toHaveBeenCalledTimes(2)
  expect(bridge.open).toHaveBeenCalledTimes(2)

  const reader = agent.connectChannel!("session-agent")
  await vi.waitFor(() => expect(reader.readyState).toBe("open"))
  f.emit({ type: "connection", connected: false })
  expect(control("_deskfleet/session/configuration", session, "connected")).toBeUndefined()
  expect(control("_deskfleet/agent/usage", { provider: "codex" }, "connected")).toBeUndefined()
  expect(control("_deskfleet/command/get", { operationId: "op" }, "connected")).toBeUndefined()
  expect(f.rpc).toHaveBeenCalledTimes(2)
  expect(bridge.open).toHaveBeenCalledTimes(3)

  const create = { context: "directory", provider: "codex", operationId: "op", deferStartup: true } as const
  await control("_deskfleet/session/create", create, "connected")
  expect(f.rpc).toHaveBeenLastCalledWith("team2", "central7", "_deskfleet/session/create", create)
  reader.close()
  await control("_deskfleet/session/configuration", session, "error")
  expect(f.rpc).toHaveBeenCalledTimes(4)
  f.remote.setLocal(false)
  await control("_deskfleet/session/configuration", session, "connected")
  expect(f.rpc).toHaveBeenCalledTimes(5)
  expect(f.rpc).toHaveBeenLastCalledWith("team2", "central7", "_deskfleet/session/configuration", session)
})

test("local Agent and terminal traffic survives control outages and reconnection without replay", async () => {
  const listeners = new Set<(event: LocalChannelEvent) => void>()
  const bridge: LocalChannelsApi = {
    open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}),
    onEvent: listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const f = fixture({ platform: "darwin", localChannels: bridge }, true)
  const machine = { ...f.machine, online: true }
  f.remote.updateMachine(machine)
  f.central.machines = vi.fn(async () => [machine])
  const terminals = [{ id: "shell1", status: "running" }]
  f.rpc.mockResolvedValue(terminals)
  const agent = f.remote.api.agent.connectChannel!("agent")
  const terminal = f.remote.api.terminal.connectChannel!("terminal")
  const incoming: unknown[] = []
  agent.onmessage = event => { incoming.push(["agent", event.data]) }
  terminal.onmessage = event => { incoming.push(["terminal", event.data]) }
  await vi.waitFor(() => { expect(agent.readyState).toBe("open"); expect(terminal.readyState).toBe("open") })
  expect(await f.remote.api.terminal.list()).toEqual(terminals)
  const expected: unknown[] = []
  async function exchange(stage: string): Promise<void> {
    for (const [id, channel] of [["agent", agent], ["terminal", terminal]] as const) {
      channel.send(`${stage}:request`)
      for (const listener of listeners) listener({ kind: "message", connectionId: id, data: `${stage}:response` })
      expected.push([id, `${stage}:response`])
    }
    await vi.waitFor(() => { expect(agent.bufferedAmount).toBe(0); expect(terminal.bufferedAmount).toBe(0) })
  }
  await exchange("before")
  f.emit({ type: "presence", teamId: machine.teamId, machineId: machine.id, online: false })
  f.emit({ type: "connection", connected: false })
  expect((await f.remote.api.desktop.target()).online).toBe(false)
  await exchange("offline")
  f.emit({ type: "connection", connected: true })
  expect(await f.remote.api.terminal.list()).toEqual(terminals)
  expect(f.central.rpc).toHaveBeenCalledTimes(1)
  f.remote.updateMachine(machine, true)
  expect((await f.remote.api.desktop.target()).online).toBe(true)
  await exchange("reconciled")
  expect(incoming).toEqual(expected)
  expect(bridge.send).toHaveBeenCalledTimes(6)
  expect(bridge.open).toHaveBeenCalledTimes(2)
  expect(bridge.close).not.toHaveBeenCalled()
  expect(f.central.createPeer).not.toHaveBeenCalled()
  expect(f.central.closePeer).not.toHaveBeenCalled()
  expect(f.remote.api.target?.local).toBe(true)
})

test("viewer reconnection waits for the authoritative roster before refreshing retained projections", async () => {
  const f = fixture()
  const machine = { ...f.machine, online: true }
  f.remote.updateMachine(machine)
  const catalog = vi.fn(), providers = vi.fn()
  f.remote.api.catalog.onChanged(catalog)
  f.remote.api.providers.onChanged(providers)
  await f.remote.api.agent.prepare!("retained-agent")
  f.rpc.mockResolvedValue([{ id: "retained-terminal" }])
  await f.remote.api.terminal.list()
  f.emit({ type: "connection", connected: false })
  f.emit({ type: "connection", connected: true })
  expect(f.remote.api.agent.history!.available()).toBe(true)
  expect(await f.remote.api.terminal.list()).toEqual([{ id: "retained-terminal" }])
  expect(f.central.rpc).toHaveBeenCalledTimes(1)
  expect(catalog).not.toHaveBeenCalled()
  f.remote.updateMachine(machine, true)
  expect(catalog).toHaveBeenCalledOnce()
  expect(providers).toHaveBeenCalledOnce()
  await f.remote.api.terminal.list()
  expect(f.central.rpc).toHaveBeenCalledTimes(2)
  expect(f.central.createPeer).toHaveBeenCalledOnce()
  expect(f.central.closePeer).not.toHaveBeenCalled()
})

test("verified local targets use direct Agent/Git and terminal channels, while desktop retains WebRTC", async () => {
  const bridge: LocalChannelsApi = { open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: () => () => {} }
  const f = fixture({ platform: "darwin", localChannels: bridge }, true)
  const agent = f.remote.api.agent.connectChannel!("agent"), terminal = f.remote.api.terminal.connectChannel!("terminal")
  await vi.waitFor(() => { expect(agent.readyState).toBe("open"); expect(terminal.readyState).toBe("open") })
  expect(bridge.open).toHaveBeenCalledWith({ connectionId: "agent", teamId: "team2", machineId: "central7", purpose: "agent" })
  expect(bridge.open).toHaveBeenCalledWith({ connectionId: "terminal", teamId: "team2", machineId: "central7", purpose: "terminal" })
  expect(f.central.createPeer).not.toHaveBeenCalled()
  expect(f.remote.api.target?.local).toBe(true)
  expect(f.remote.api.agent.control!("_deskfleet/git/branches", { workspaceId: "1" })).toBeUndefined()
  await f.remote.api.desktop.prepare!("desktop")
  expect(f.central.createPeer).toHaveBeenCalledWith("team2", "central7", "desktop")
  f.remote.dispose()
  expect(agent.readyState).toBe("closed")
  expect(terminal.readyState).toBe("closed")
})

test("Web and unverified desktop targets never select the local bridge", () => {
  const bridge = { open: vi.fn() } as unknown as LocalChannelsApi
  const web = fixture({ localChannels: bridge }, true), remote = fixture({ platform: "darwin", localChannels: bridge })
  expect(web.remote.api.agent.connectChannel).toBeUndefined()
  expect(remote.remote.api.terminal.connectChannel).toBeUndefined()
  expect(bridge.open).not.toHaveBeenCalled()
})

test("a selected local target reports a missing bridge instead of falling back to WebRTC", () => {
  const f = fixture({ platform: "darwin" }, true)
  expect(() => f.remote.api.agent.connectChannel!("agent")).toThrow("Local message channels are unavailable")
  expect(f.central.createPeer).not.toHaveBeenCalled()
})

test("locality changes update existing signaling objects and keep management subscriptions", async () => {
  const bridge: LocalChannelsApi = { open: vi.fn(async () => {}), send: vi.fn(async () => {}), close: vi.fn(async () => {}), onEvent: () => () => {} }
  const f = fixture({ platform: "darwin", localChannels: bridge }), agent = f.remote.api.agent, terminal = f.remote.api.terminal, catalog = vi.fn()
  f.remote.api.catalog.onChanged(catalog)
  f.remote.setLocal(true)
  const channel = agent.connectChannel!("direct")
  await vi.waitFor(() => expect(channel.readyState).toBe("open"))
  expect(terminal.connectChannel).toBeTypeOf("function")
  expect(agent.control!("_deskfleet/git/branches", { workspaceId: "1" })).toBeUndefined()
  const projectChoices = { provider: "codex", workspaceId: "1", cache: true, includeMatrix: false }
  expect(agent.control!("_deskfleet/agent/configuration", projectChoices)).toBeUndefined()
  await agent.control!("_deskfleet/agent/configuration", { provider: "codex", cache: true })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/agent/configuration", { provider: "codex", cache: true })
  channel.close()
  f.remote.setLocal(false)
  expect(agent.connectChannel).toBeUndefined()
  expect(terminal.connectChannel).toBeUndefined()
  expect(f.remote.api.target?.local).toBe(false)
  await agent.control!("_deskfleet/git/branches", { workspaceId: "1" })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/git/branches", { workspaceId: "1" })
  await agent.control!("_deskfleet/agent/configuration", projectChoices)
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/agent/configuration", projectChoices)
  f.emit({ type: "catalogChanged", teamId: "team2", machineId: "central7" })
  await Promise.resolve()
  expect(catalog).toHaveBeenCalledOnce()
})
test("passes TURN config to the browser, preserves peers during signaling loss, and closes authorization at 24 hours", async () => {
  vi.useFakeTimers(); const f = fixture(); const events = vi.fn()
  f.remote.api.agent.onEvent(events)
  expect(await f.remote.api.agent.prepare!("local-peer")).toEqual([{ urls: ["turn:relay.example"], username: "user", credential: "temporary" }])
  f.emit({ type: "connection", connected: false })
  expect(events).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(86_400_000)
  expect(events).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "local-peer", kind: "error" }))
})
test("revokes only the matching peer and sends management over the central RPC", async () => {
  const f = fixture(); const events = vi.fn(); f.remote.api.agent.onEvent(events)
  await f.remote.api.agent.prepare!("local-peer")
  f.emit({ type: "peerRevoked", peerId: "another-peer", reason: "revoked" })
  expect(events).not.toHaveBeenCalled()
  f.emit({ type: "peerRevoked", peerId: "peer1", reason: "membership_removed" })
  expect(events).toHaveBeenCalledWith({ sessionId: "local-peer", kind: "error", error: "membership_removed" })
  await f.remote.api.agent.control!("_deskfleet/session/archive", { sessionId: "1", operationId: "archive-op" })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/session/archive", { sessionId: "1", operationId: "archive-op" })
  await f.remote.api.agent.control!("_deskfleet/session/rename", { sessionId: "1", operationId: "rename-op", title: "Investigate payment errors" })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/session/rename", { sessionId: "1", operationId: "rename-op", title: "Investigate payment errors" })
  await f.remote.api.agent.control!("_deskfleet/session/read", { sessionId: "1", operationId: "read-op", throughSeq: "42" })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/session/read", { sessionId: "1", operationId: "read-op", throughSeq: "42" })
  await f.remote.api.agent.control!("_deskfleet/session/unread", { sessionId: "1", operationId: "unread-op" })
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/session/unread", { sessionId: "1", operationId: "unread-op" })
  expect(f.remote.api.agent.control!("_deskfleet/input/submit", { sessionId: "1", operationId: "prompt", content: [], delivery: "backlog" })).toBeUndefined()
  expect(await f.remote.api.agent.history!.list()).toEqual([{ id: "1", working: false }])
})

test.each(["agent", "terminal", "desktop"] as const)("records %s grants and the first observed connection outcome", async feature => {
  const f = fixture(), sink = vi.fn()
  setPeerTelemetrySink(sink)
  await f.remote.api[feature].prepare!("local-peer")
  const connected = { kind: "stateChanged", state: "connected" } as const
  f.emit({ type: "peerEvent", peerId: "other-peer", event: connected })
  f.emit({ type: "peerEvent", peerId: "peer1", event: connected })
  f.emit({ type: "peerEvent", peerId: "peer1", event: connected })
  const failed = { kind: "stateChanged", state: "failed" } as const
  f.emit({ type: "peerEvent", peerId: "peer1", event: failed })
  expect(sink.mock.calls.map(([event]) => event)).toEqual([
    { name: "peer_connection", teamId: "team2", metadata: { feature, relay: "allowed", outcome: "connected" } },
  ])
})

test("an offer failure records a failed attempt without exporting its error", async () => {
  const f = fixture(), sink = vi.fn()
  setPeerTelemetrySink(sink)
  await f.remote.api.agent.prepare!("local-peer")
  vi.mocked(f.central.offerPeer).mockRejectedValueOnce(new Error("Sensitive server details"))
  await expect(f.remote.api.agent.offer({ sessionId: "local-peer", sdp: "offer" })).rejects.toThrow("Sensitive server details")
  expect(sink).toHaveBeenLastCalledWith({ name: "peer_connection", teamId: "team2", metadata: { feature: "agent", relay: "allowed", outcome: "failed" } })
})

test.each([false, true])("terminal hints refresh only the matching online registration's terminal list (managed sync %s)", async managed => {
  const f = fixture({}, false, managed)
  const hint = { type: "terminalsChanged", teamId: f.machine.teamId, machineId: f.machine.id } as const
  const changed = vi.fn(), other = vi.fn()
  const stop = f.remote.api.terminal.onListChanged!(changed)
  f.emit(hint)
  f.remote.updateMachine({ ...f.machine, online: true })
  f.remote.api.catalog.onChanged(other)
  f.remote.api.providers.onChanged(other)
  f.emit({ ...hint, teamId: "another-team" })
  f.emit({ ...hint, machineId: "another-machine" })
  expect(changed).not.toHaveBeenCalled()
  f.emit(hint)
  await Promise.resolve()
  expect(changed).toHaveBeenCalledOnce()
  expect(other).not.toHaveBeenCalled()
  f.emit({ type: "connection", connected: false })
  f.emit(hint)
  expect(changed).toHaveBeenCalledOnce()
  stop()
  f.remote.updateMachine({ ...f.machine, online: true }, true)
  f.emit(hint)
  expect(changed).toHaveBeenCalledOnce()
})

test("retains known terminal tabs during a daemon signaling outage", async () => {
  const f = fixture()
  const shells = [{ id: "shell1", status: "running" }]
  f.rpc.mockResolvedValue(shells)
  f.emit({ type: "presence", teamId: "team2", machineId: "central7", online: true })
  expect(await f.remote.api.terminal.list()).toEqual(shells)
  f.emit({ type: "presence", teamId: "team2", machineId: "central7", online: false })
  expect(await f.remote.api.terminal.list()).toEqual(shells)
  expect(f.central.rpc).toHaveBeenCalledTimes(1)
})

test("system status reads the selected remote machine without opening a peer", async () => {
  const f = fixture()
  const status = { sampledAt: 1_793_000_000_000, cpuUsagePercent: 37.5, daemonVersion: "2.3.4" }
  f.rpc.mockResolvedValue(status)
  expect(await f.remote.api.system!.status()).toEqual(status)
  expect(await f.remote.api.desktop.daemonVersion!()).toBe(status.daemonVersion)
  expect(f.central.rpc).toHaveBeenCalledTimes(2)
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "systemStatus", {})
  expect(f.central.createPeer).not.toHaveBeenCalled()
  f.rpc.mockRejectedValueOnce(new Error("Machine is offline"))
  await expect(f.remote.api.system!.status()).rejects.toThrow("Machine is offline")
})

test("desktop control is requested explicitly when starting its authorized peer", async () => {
  const f = fixture()
  await f.remote.api.desktop.prepare!("desktop")
  await f.remote.api.desktop.start({ sessionId: "desktop", displayId: 2 })
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer1", { displayId: 2 })
  await f.remote.api.desktop.start({ sessionId: "desktop", displayId: 2, control: true })
  expect(f.central.startPeer).toHaveBeenLastCalledWith("peer1", { displayId: 2, control: true })
})

test("desktop discovery reads capabilities published after enrollment and later permission changes", async () => {
  const f = fixture()
  const current: Machine = { id: "central7", teamId: "team2", name: "Remote", originId: "origin", localMachineId: "1", capabilities: {}, online: true }
  f.central.machines = vi.fn(async () => [structuredClone(current)])
  f.emit({ type: "presence", teamId: "team2", machineId: "central7", online: true })
  expect(await f.remote.api.desktop.target()).toEqual({ id: "central7", name: "Remote", online: true, desktop: false })
  current.capabilities = { desktop: true }
  expect(await f.remote.api.desktop.target()).toEqual({ id: "central7", name: "Remote", online: true, desktop: true })
  current.capabilities.platform = "win32"
  expect((await f.remote.api.desktop.target()).platform).toBe("win32")
  expect(f.remote.api.platform).toBe("web")
  f.emit({ type: "presence", teamId: "team2", machineId: "central7", online: false })
  expect((await f.remote.api.desktop.target()).online).toBe(false)
  current.capabilities = { desktop: false }
  expect((await f.remote.api.desktop.target()).desktop).toBe(false)
  expect(f.central.machines).toHaveBeenLastCalledWith("team2")
})

test("desktop discovery does not reuse capabilities after the machine is removed", async () => {
  const f = fixture()
  f.central.machines = vi.fn(async () => [])
  await expect(f.remote.api.desktop.target()).rejects.toThrow("Machine is no longer available in this team")
})

test.each([
  ["free_plan", "plan does not include TURN relay"],
  ["turn_quota_exhausted", "monthly TURN relay allowance"],
  ["metering_unavailable", "TURN relay is temporarily unavailable"],
] as const)("preserves direct ICE and explains a later failure for %s", async (reason, message) => {
  const f = fixture()
  const grant = await f.central.createPeer("team2", "central7", "agent")
  vi.mocked(f.central.createPeer).mockResolvedValue({ ...grant, iceServers: [{ urls: ["stun:example.test"] }], relayDeniedReason: reason })
  expect(await f.remote.api.agent.prepare!("direct")).toEqual([{ urls: ["stun:example.test"] }])
  expect(f.remote.api.agent.connectionFailure!("direct")).toContain(message)
  expect(f.remote.api.terminal.connectionFailure!("direct")).toContain(message)
  expect(f.remote.api.desktop.connectionFailure!("direct")).toContain(message)
  expect(f.remote.api.agent.connectionFailureReason!("direct")).toBe(reason)
  expect(f.remote.api.terminal.connectionFailureReason!("direct")).toBe(reason)
  expect(f.remote.api.desktop.connectionFailureReason!("direct")).toBe(reason)
  await f.remote.api.agent.close("direct")
  expect(f.remote.api.agent.connectionFailure!("direct")).toBeUndefined()
  expect(f.remote.api.desktop.connectionFailureReason!("direct")).toBeUndefined()
})


test.each(["starting", "running", "cancelling", "completed", "failed", "cancelled"])("catalog activity projects %s turns", async state => {
  const f = fixture()
  f.central.sessions = vi.fn(async () => [{ session: { id: "1" }, turns: [{ id: "turn", state }] }] as never)
  expect(await f.remote.api.agent.history!.list()).toEqual([{ id: "1", working: ["starting", "running", "cancelling"].includes(state) }])
})

test("catalog activity distinguishes pending permissions and questions from running turns", async () => {
  const f = fixture()
  f.central.sessions = vi.fn(async () => [
    { session: { id: "1" }, turns: [{ id: "turn", state: "running" }], permissions: [{ id: "p1", state: "pending" }], elicitations: [{ id: "e1", state: "pending" }] },
    { session: { id: "2" }, turns: [{ id: "turn", state: "running" }], permissions: [{ id: "p1", state: "resolved" }], elicitations: [{ id: "e1", state: "pending" }] },
    { session: { id: "3" }, turns: [{ id: "turn", state: "running" }], permissions: [{ id: "p1", state: "resolved" }], elicitations: [{ id: "e1", state: "resolved" }] },
  ] as never)
  expect(await f.remote.api.agent.history!.list()).toEqual([
    { id: "1", working: "permission" },
    { id: "2", working: "question" },
    { id: "3", working: true },
  ])
})

test("authoritative _deskfleet/session/list control RPC runs only when machine is online and roster is ready", async () => {
  const f = fixture()
  expect(f.remote.api.agent.history!.liveReady!()).toBe(false)
  expect(f.remote.api.agent.control!("_deskfleet/session/list", {})).toBeUndefined()
  const records = [{ id: "85", archiveState: "archived", lastEventSeq: "494" }]
  f.rpc.mockResolvedValueOnce(records)
  f.remote.updateMachine({ ...f.machine, online: true }, true)
  expect(f.remote.api.agent.history!.liveReady!()).toBe(true)
  await expect(f.remote.api.agent.control!("_deskfleet/session/list", {})).resolves.toEqual(records)
  expect(f.central.rpc).toHaveBeenCalledWith("team2", "central7", "_deskfleet/session/list", {})
  f.emit({ type: "connection", connected: true })
  expect(f.remote.api.agent.history!.liveReady!()).toBe(false)
  expect(f.remote.api.agent.control!("_deskfleet/session/list", {})).toBeUndefined()
  f.remote.updateMachine({ ...f.machine, online: false }, true)
  expect(f.remote.api.agent.history!.liveReady!()).toBe(false)
})

test("background live catalog read waits for roster and uses automatic trigger while explicit live catalog retains user trigger", async () => {
  const f = fixture()
  const cached = { machineName: "Mac", workspaces: [], worktrees: [], sessions: [] }
  ;(f.central as unknown as { catalog: ReturnType<typeof vi.fn> }).catalog = vi.fn().mockResolvedValue({ snapshot: cached })
  await expect(f.remote.api.catalog.list({ live: true, background: true })).resolves.toEqual(cached)
  expect(f.central.rpc).not.toHaveBeenCalled()

  f.remote.updateMachine({ ...f.machine, online: true }, true)
  const failure = () => centralRequestFailure(new TypeError("fetch failed"), { method: "POST", path: "/api/teams/team2/machines/central7/rpc", elapsedMs: 10 })
  const bg = failure(), fg = failure()
  f.rpc.mockRejectedValueOnce(bg).mockRejectedValueOnce(fg)
  await expect(f.remote.api.catalog.list({ live: true, background: true })).rejects.toBe(bg)
  await expect(f.remote.api.catalog.list({ live: true })).rejects.toBe(fg)
  expect(bg.diagnostics.trigger).toBe("background")
  expect(fg.diagnostics.trigger).toBe("user")
})

test("draft configuration probe releases use background trigger while configuration reads stay unknown", async () => {
  const f = fixture()
  const reported = remoteMachineClient(
    { platform: "web", locale: "en-US" } as DeskfleetDesktopApi,
    reportingCentral(f.central, () => {}),
    f.machine,
  )
  disposers.push(reported.dispose)
  const failure = () => centralRequestFailure(new TypeError("fetch failed"), {
    method: "POST", path: "/api/teams/team2/machines/central7/rpc",
    body: { method: "_deskfleet/agent/configuration", params: { provider: "codex" } }, elapsedMs: 10,
  })
  const releaseError = failure(), readError = failure()
  f.rpc.mockRejectedValueOnce(releaseError).mockRejectedValueOnce(readError)
  await expect(reported.api.agent.control!("_deskfleet/agent/configuration", { provider: "codex", probeId: "11111111-1111-4111-8111-111111111111", release: true })).rejects.toBe(releaseError)
  await expect(reported.api.agent.control!("_deskfleet/agent/configuration", { provider: "codex", cache: true })).rejects.toBe(readError)
  expect(releaseError.diagnostics.trigger).toBe("background")
  expect(readError.diagnostics.trigger).toBe("unknown")
})
