import assert from "node:assert/strict"
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import { FILE_CHUNK_BYTES } from "@deskfleet/protocol/files"
import type { RemoteMcpRequest } from "@deskfleet/protocol/generated/central-control"
import { writeRemoteAgentSettings } from "../machine/host-settings.ts"
import { makeTestOperations, makeTestSessionRecord, makeTestSnapshot } from "./test-fixtures.ts"
import { dispatchMcp } from "./dispatch.ts"
import { dispatchRemoteFileTransfer, RemoteMcpFileEndpoint } from "./files.ts"
import { RemoteMcp } from "./remote.ts"

const scope = { sessionId: "coordinator", workspaceId: "workspace" }
const actor = { kind: "user" as const, userId: "user", deviceId: "login" }
const operations = makeTestOperations({
  agents: {
    requireActive: async () => makeTestSnapshot(makeTestSessionRecord(scope.sessionId, { workspaceId: scope.workspaceId })),
  },
})
const readOnly = { allowRead: true, allowOperate: false }
const operate = { allowRead: false, allowOperate: true }

async function fixture(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "df-mcp-copy-")))
  const producer = join(root, "producer"), consumer = join(root, "consumer")
  const sourcePath = join(producer, "results"), destinationDirectory = join(consumer, "incoming")
  const reader = new RemoteMcp(producer, operations), writer = new RemoteMcp(consumer, operations)
  t.after(async () => { reader.close(); writer.close(); await rm(root, { force: true, recursive: true }) })
  await mkdir(join(sourcePath, "empty"), { recursive: true })
  await mkdir(destinationDirectory, { recursive: true })
  const bytes = Buffer.alloc(FILE_CHUNK_BYTES + 7, 0xfe)
  await writeFile(join(sourcePath, "build.bin"), bytes)
  await writeRemoteAgentSettings(producer, readOnly)
  await writeRemoteAgentSettings(consumer, operate)

  const methods: string[] = []
  const params = { sourceMachineId: "producer", destinationMachineId: "consumer", sourcePath, destinationDirectory }
  const relay = async (request: RemoteMcpRequest) => {
    const { machineId, operation, arguments: args, ...delegation } = request
    assert.deepEqual(delegation, { userId: actor.userId, deviceId: actor.deviceId, sessionId: scope.sessionId })
    assert.ok(machineId === "producer" || machineId === "consumer")
    assert.equal(operation, machineId === "producer" ? "filesRead" : "filesWrite")
    methods.push(String(args.method))
    const service = machineId === "producer" ? reader : writer
    return service.handle("remoteMcp", {
      source: { teamId: "team", machineId: "caller", sessionId: request.sessionId }, operation, arguments: args,
    }, { ...actor, sourceMachine: { id: "caller", originId: "origin" } }, { teamId: "team", machineId })
  }
  const files = (remote: typeof relay) => ({
    transfer: (operation: "fileUpload" | "fileDownload" | "fileCopy", args: Record<string, unknown>, signal?: AbortSignal) =>
      dispatchRemoteFileTransfer(operation, args, machineId => new RemoteMcpFileEndpoint((call, payload) =>
        remote({ userId: actor.userId, deviceId: actor.deviceId, sessionId: scope.sessionId, operation: call, machineId, arguments: payload })), signal),
  })
  const copy = (changes = {}, remote = relay, signal?: AbortSignal) =>
    dispatchMcp(operations, "remoteMcp/fileCopy", { ...params, ...changes }, actor, scope, remote, undefined, undefined, { signal: signal ?? new AbortController().signal, files: files(remote) })
  return { params, producer, consumer, bytes, methods, relay, copy }
}

test("a coordinator relays a binary directory between two remote machines and learns its published path", async t => {
  const { copy, params, bytes, methods } = await fixture(t)
  const original = join(params.destinationDirectory, "results")
  await mkdir(original)
  await assert.rejects(copy(), /already exists/)
  const skipped = await copy({ conflict: "skip" }) as Record<string, unknown>
  assert.equal(skipped.skipped, true)
  assert.equal(skipped.destinationPath, undefined)
  assert.ok(!methods.includes("read"))

  const destinationPath = join(params.destinationDirectory, "results (1)")
  assert.deepEqual(await copy({ conflict: "rename" }), {
    ...params, destinationPath, name: "results", kind: "directory", skipped: false,
    transferredBytes: bytes.length, totalBytes: bytes.length,
  })
  assert.equal(methods.filter(method => method === "write").length, 2)
  assert.deepEqual(await readFile(join(destinationPath, "build.bin")), bytes)
  assert.deepEqual(await readdir(join(destinationPath, "empty")), [])
  assert.deepEqual(await readdir(original), [])
})

test("remote copies require distinct targets and reject injected authority before contacting either host", async t => {
  const { copy, methods } = await fixture(t)
  await assert.rejects(copy({ sourceMachineId: "consumer" }), /different remote machines/)
  await assert.rejects(copy({ destinationMachineId: " " }), /destinationMachineId/)
  await assert.rejects(copy({ teamId: "other" }), /Unrecognized key/)
  await assert.rejects(copy({ machineId: "other" }), /Unrecognized key/)
  assert.deepEqual(methods, [])
})

test("file copy checks each host independently and cleans up if write permission is revoked mid-transfer", async t => {
  const { copy, params, producer, consumer, methods, relay } = await fixture(t)
  await writeRemoteAgentSettings(producer, { allowRead: false, allowOperate: false })
  await assert.rejects(copy(), /does not allow/)
  assert.deepEqual(methods, ["stat"])
  await writeRemoteAgentSettings(producer, readOnly)
  await writeRemoteAgentSettings(consumer, readOnly)
  await assert.rejects(copy(), /operate/)
  assert.ok(!methods.includes("read"))

  await writeRemoteAgentSettings(consumer, operate)
  await assert.rejects(copy({}, async request => {
    const result = await relay(request)
    if (request.arguments.method === "write") await writeRemoteAgentSettings(consumer, readOnly)
    return result
  }), /operate/)
  assert.ok(methods.includes("closeRead"))
  assert.ok(methods.includes("abort"))
  assert.ok(!methods.includes("commit"))
  assert.deepEqual(await readdir(params.destinationDirectory), [])
})

test("revoking the coordinator lease aborts the transfer and drains cleanup on both endpoints", async t => {
  const { copy, params, methods, relay } = await fixture(t)
  const controller = new AbortController()
  await assert.rejects(copy({}, async request => {
    const result = await relay(request)
    if (request.arguments.method === "read") controller.abort(new Error("Lease ended"))
    return result
  }, controller.signal), /Lease ended/)
  assert.ok(methods.includes("closeRead"))
  assert.ok(methods.includes("abort"))
  assert.ok(!methods.includes("write"))
  assert.deepEqual(await readdir(params.destinationDirectory), [])
})

test("cancellation after the last file finishes still prevents publication", async t => {
  const { copy, params, methods, relay } = await fixture(t)
  const controller = new AbortController()
  await assert.rejects(copy({}, async request => {
    const result = await relay(request)
    if (request.arguments.method === "finish") controller.abort(new Error("Lease ended"))
    return result
  }, controller.signal), /Lease ended/)
  assert.ok(!methods.includes("commit"))
  assert.ok(methods.includes("abort"))
  assert.deepEqual(await readdir(params.destinationDirectory), [])
})

test("a lease ending while the commit reply is in flight preserves the actual published path", async t => {
  const { copy, params, methods, relay, bytes } = await fixture(t)
  await mkdir(join(params.destinationDirectory, "results"))
  const controller = new AbortController()
  const result = await copy({ conflict: "rename" }, async request => {
    const response = await relay(request)
    if (request.arguments.method === "commit") controller.abort(new Error("Lease ended"))
    return response
  }, controller.signal)
  const destinationPath = join(params.destinationDirectory, "results (1)")
  assert.ok(controller.signal.aborted)
  assert.partialDeepStrictEqual(result, { destinationPath, skipped: false })
  assert.deepEqual(await readFile(join(destinationPath, "build.bin")), bytes)
  assert.ok(!methods.includes("abort"))
})

for (const conflict of ["ask", "skip"]) {
  test(`cancellation during commit preserves the receiver's ${conflict} conflict outcome`, async t => {
    const { copy, params, methods, relay } = await fixture(t)
    const controller = new AbortController()
    const pending = copy({ conflict }, async request => {
      if (request.arguments.method === "commit") {
        controller.abort(new Error("Lease ended"))
        await mkdir(join(params.destinationDirectory, "results"))
      }
      return relay(request)
    }, controller.signal)
    if (conflict === "ask") await assert.rejects(pending, /already exists/)
    else assert.partialDeepStrictEqual(await pending, { skipped: true })
    assert.ok(controller.signal.aborted)
    assert.equal(methods.includes("abort"), conflict === "ask")
    assert.deepEqual(await readdir(params.destinationDirectory), ["results"])
    assert.deepEqual(await readdir(join(params.destinationDirectory, "results")), [])
  })
}

test("remote file transfers require a files peer and do not send chunks on the control route", async t => {
  const { params, relay, methods } = await fixture(t)
  await assert.rejects(
    dispatchMcp(operations, "remoteMcp/fileCopy", params, actor, scope, relay),
    /file transfer is unavailable/,
  )
  assert.deepEqual(methods, [])
})
