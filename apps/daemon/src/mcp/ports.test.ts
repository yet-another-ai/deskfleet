import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { HttpError } from "@deskfleet/client/request-diagnostics"
import { gatewayInvoker } from "@deskfleet/mcp"
import type { NativePeer } from "@deskfleet/native"
import type { PeerAuthorization } from "@deskfleet/protocol/central"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { AgentMcp } from "../agent/mcp.ts"
import type { MachineOperations } from "../machine/operations.ts"
import { dispatchMcp } from "./dispatch.ts"
import { McpPortForwards } from "./ports.ts"

const source = { serverId: "server", teamId: "team", machineId: "source", originId: "origin" }
const delegation = { sessionId: "caller", userId: "user", deviceId: "login" }
const args = { machineId: "worker", targetPort: 3000 }
const peers = { async openPortTransport(): Promise<never> { assert.fail("Unexpected native peer") } }
const grant = {
  peerId: randomUUID(), iceServers: [],
  authorization: {
    serverId: source.serverId, teamId: source.teamId, purpose: "ports" as const, transport: "webrtc" as const, actions: ["ports:forward"],
    targetMachine: { id: args.machineId, originId: "target-origin", localMachineId: "1" },
    actor: { kind: "user" as const, userId: delegation.userId, deviceId: delegation.deviceId,
      sourceMachine: { originId: source.originId, id: source.machineId, sessionId: delegation.sessionId } },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
}

test("only loopback TCP ports on another machine can be requested and callers cannot supply signaling", async t => {
  const remote = t.mock.fn(async () => { throw new Error("unexpected backend request") })
  const ports = new McpPortForwards(source, delegation, peers, remote, () => () => {})
  t.after(() => ports.close())
  const { signal } = new AbortController()
  for (const invalid of [
    { teamId: "other" }, { machineId: source.machineId }, { targetHost: "192.168.1.1" }, { targetHost: "example.com" },
    { localHost: "0.0.0.0" }, { localPort: -1 }, { targetPort: 0 }, { targetPort: 65536 }, { targetPort: 3.5 },
    { action: "offer", sdp: "untrusted" }, { peerId: grant.peerId }, { sessionId: "other" },
  ]) await assert.rejects(ports.dispatch("portForward", { ...args, ...invalid }, signal))
  await assert.rejects(ports.dispatch("portForwards", { sessionId: "other" }, signal))
  await assert.rejects(ports.dispatch("portForwardStop", { peerId: grant.peerId }, signal))
  assert.deepEqual(await ports.dispatch("portForwardStop", { id: grant.peerId }, signal), { stopped: false })
  assert.equal(remote.mock.callCount(), 0)
})

test("a grant for another Team or lease cannot start a listener", async t => {
  const { signal } = new AbortController()
  const auth = grant.authorization
  for (const change of [
    { teamId: "other" }, { actions: [] }, { targetMachine: { id: "other" } },
    { actor: { ...auth.actor, sourceMachine: { ...auth.actor.sourceMachine, sessionId: "other" } } },
  ]) {
    const ports = new McpPortForwards(source, delegation, peers,
      async () => ({ ...grant, authorization: { ...auth, peerId: grant.peerId, ...change } }), () => () => {})
    t.after(() => ports.close())
    await assert.rejects(ports.dispatch("portForward", args, signal), /Invalid delegated port authorization/)
    assert.deepEqual(await ports.dispatch("portForwards", {}, signal), [])
  }
})

function gate() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

for (const recovery of ["initial omission", "omission during check", "close during check", "later omission", "changed grant"] as const) {
  test(`source reconciliation retires a listener once: ${recovery}`, { timeout: 5_000 }, async t => {
    const authorization: PeerAuthorization = { ...grant.authorization, peerId: grant.peerId }
    let reconcile!: (current?: PeerAuthorization) => Promise<void>
    let finish!: (value: null) => void
    const ended = new Promise<null>(done => { finish = done })
    let opened = false
    const peer = {
      async listenPortForward() { return 41000 },
      async createOffer() { return "offer" },
      async acceptAnswer() {},
      async nextEvent() {
        if (opened) return ended
        opened = true
        return { kind: "dataChannelOpen", label: "deskfleet-ports" }
      },
    } as unknown as NativePeer
    const close = t.mock.fn(async () => { finish(null) })
    const checks: RemoteMcpRequest[] = []
    const started = gate(), release = gate()
    let status = 200
    const ports = new McpPortForwards(source, delegation, {
      async openPortTransport(_id, _expires, _config, onSnapshot) {
        reconcile = onSnapshot
        return { peer, close }
      },
    }, async (request, signal) => {
      switch (request.arguments.action) {
        case "create": return { ...grant, authorization }
        case "offer": return { sdp: "answer" }
        case "check":
          checks.push(request)
          if (recovery === "close during check") {
            assert.ok(signal)
            signal.addEventListener("abort", release.resolve, { once: true })
            started.resolve()
            await release.promise
            signal.throwIfAborted()
          }
          if (recovery === "omission during check" && checks.length === 1) {
            started.resolve()
            await release.promise
            return { active: true }
          }
          if (status !== 200) throw new HttpError(status, "check failed")
          return { active: true }
        case "close": return
        default: assert.fail("Unexpected signaling request")
      }
    }, () => () => {})
    t.after(() => ports.close())
    const { signal } = new AbortController()
    const forward = await ports.dispatch("portForward", args, signal)
    const list = () => ports.dispatch("portForwards", {}, signal)
    if (recovery === "initial omission") {
      // The HTTP response can arrive ahead of an older control snapshot.
      await Promise.all([reconcile(), reconcile()])
      assert.deepEqual(checks, [{ ...delegation, machineId: args.machineId, operation: "portForward",
        arguments: { action: "check", peerId: grant.peerId } }])
      status = 503
      await reconcile()
      assert.deepEqual(await list(), [forward])
      status = 403
      await reconcile()
      assert.equal(checks.length, 3)
    } else if (recovery === "omission during check") {
      const first = reconcile()
      await started.promise
      status = 404
      const newer = [reconcile(), reconcile()]
      await Promise.resolve()
      assert.equal(checks.length, 1)
      release.resolve()
      await Promise.all([first, ...newer])
      assert.equal(checks.length, 2)
    } else if (recovery === "close during check") {
      const first = reconcile()
      await started.promise
      const next = reconcile()
      await ports.close()
      await Promise.all([first, next])
      assert.equal(checks.length, 1)
    } else {
      await reconcile(structuredClone(authorization))
      assert.deepEqual(await list(), [forward])
      await reconcile(recovery === "later omission" ? undefined : { ...authorization, teamId: "different" })
      assert.equal(checks.length, 0)
    }
    assert.deepEqual(await list(), [])
    assert.equal(close.mock.callCount(), 1)
  })
}

test("revoking the MCP lease cancels pending setup and releases the late grant", { timeout: 5_000 }, async t => {
  const creating = gate(), release = gate(), closed = gate()
  const requests: RemoteMcpRequest[] = []
  const remote = async (request: RemoteMcpRequest) => {
    requests.push(request)
    if (request.arguments.action === "create") {
      creating.resolve()
      await release.promise
      return { ...grant, authorization: { ...grant.authorization, peerId: grant.peerId } }
    }
    if (request.arguments.action === "close") closed.resolve()
  }
  const operations = { agents: { requireActive: async () => ({ session: { id: delegation.sessionId } }) } } as unknown as MachineOperations
  let subscriptions = 0
  const gateway = new AgentMcp({
    async authorize() {},
    ports: () => new McpPortForwards(source, delegation, peers, remote,
      () => { subscriptions++; return () => { subscriptions-- } }),
    dispatch: (method, params, actor, scope, context) =>
      dispatchMcp(operations, method, params, actor, scope, remote, undefined, undefined, context),
  })
  await gateway.init()
  t.after(() => { release.resolve(); return gateway.close() })
  const lease = await gateway.lease(delegation.sessionId, undefined, { kind: "user", userId: delegation.userId, deviceId: delegation.deviceId })
  const server = lease.servers[0]!
  assert.ok("env" in server)
  const env = Object.fromEntries(server.env.map(entry => [entry.name, entry.value]))
  const call = gatewayInvoker(env.DESKFLEET_MCP_ENDPOINT!, env.DESKFLEET_MCP_TOKEN!)
  const rejected = assert.rejects(call("deskfleet_remote_port_forward", args), /cancelled/)
  await creating.promise
  lease.close()
  await rejected
  release.resolve()
  await closed.promise
  assert.equal(subscriptions, 0)
  const expected = { ...delegation, machineId: args.machineId, operation: "portForward" }
  assert.deepEqual(requests, [
    { ...expected, arguments: { action: "create" } },
    { ...expected, arguments: { action: "close", peerId: grant.peerId } },
  ])
})
