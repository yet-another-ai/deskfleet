import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { McpFiles } from "./files-peer.ts"

const source = { serverId: "server", teamId: "team", machineId: "source", originId: "origin" }
const delegation = { sessionId: "caller", userId: "user", deviceId: "login" }
const peers = { async openPortTransport(): Promise<never> { assert.fail("Unexpected native peer") } }
const grant = {
  peerId: randomUUID(), iceServers: [],
  authorization: {
    serverId: source.serverId, teamId: source.teamId, purpose: "files" as const, transport: "webrtc" as const, actions: ["files:read", "files:write"],
    targetMachine: { id: "worker", originId: "target-origin", localMachineId: "1" },
    actor: { kind: "user" as const, userId: delegation.userId, deviceId: delegation.deviceId,
      sourceMachine: { originId: source.originId, id: source.machineId, sessionId: delegation.sessionId } },
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
}

async function localFile(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "df-mcp-files-peer-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const sourcePath = join(root, "payload.bin")
  await writeFile(sourcePath, "payload")
  return { sourcePath, destinationDirectory: root }
}

test("delegated file peers reject grants for another Team or lease and never fall back to control-plane chunks", async t => {
  const requests: RemoteMcpRequest[] = []
  const paths = await localFile(t)
  const files = new McpFiles(source, delegation, peers, async request => {
    requests.push(request)
    if (request.arguments.action === "create") {
      return { ...grant, authorization: { ...grant.authorization, peerId: grant.peerId, teamId: "other" } }
    }
    if (request.arguments.action === "close") return
    assert.fail("Unexpected signaling request")
  }, () => () => {})
  t.after(() => files.close())
  await assert.rejects(files.transfer("fileUpload", {
    machineId: "worker", sourcePath: paths.sourcePath, destinationDirectory: paths.destinationDirectory,
  }), /Invalid delegated file authorization|File connection|closed|failed/)
  assert.ok(requests.every(request => request.operation === "filePeer"))
  assert.ok(!requests.some(request => request.operation === "filesRead" || request.operation === "filesWrite"))
})

test("file peer setup failure fails the transfer without Base64 control-plane fallback", async t => {
  const requests: RemoteMcpRequest[] = []
  const paths = await localFile(t)
  const files = new McpFiles(source, delegation, peers, async request => {
    requests.push(request)
    throw new Error("WebRTC signaling failed")
  }, () => () => {})
  t.after(() => files.close())
  await assert.rejects(files.transfer("fileUpload", {
    machineId: "worker", sourcePath: paths.sourcePath, destinationDirectory: paths.destinationDirectory,
  }), /WebRTC signaling failed|File connection|closed|failed/)
  assert.ok(requests.length > 0)
  assert.ok(requests.every(request => request.operation === "filePeer"))
})
