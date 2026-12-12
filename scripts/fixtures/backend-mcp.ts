import assert from "node:assert/strict"
import { once } from "node:events"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { writeRemoteAgentSettings } from "../../apps/daemon/src/machine/host-settings.ts"
import type { ToolInvoker } from "../../packages/mcp/src/server.ts"
import type { PortForward } from "../../packages/client/src/ports.ts"
import { until } from "./backend-peer.ts"

/** One coordinator hands off work between two independent worker registrations. */
export async function smokeMcpHandoff(
  directory: string, machineId: string, destinationMachineId: string, invoke?: ToolInvoker, worker?: ToolInvoker,
): Promise<void> {
  assert.ok(invoke, "The Session must receive the built-in MCP server")
  assert.ok(worker)
  const host = join(directory, "daemon-1")
  const consumer = join(directory, "daemon-2")
  const payload = Buffer.alloc(150_007, 0xfb)
  const path = join(directory, "intermediate.bin")
  const incoming = join(directory, "incoming")
  const returned = join(directory, "returned")
  await Promise.all([writeFile(path, payload), mkdir(incoming), mkdir(returned)])
  const service = createServer((_req, res) => res.end(payload))
  service.listen(0, "127.0.0.1")
  await once(service, "listening")
  const start = () => invoke("deskfleet_remote_port_forward", {
    machineId, targetPort: (service.address() as AddressInfo).port,
  }) as Promise<PortForward>
  const list = () => invoke("deskfleet_remote_port_forwards", {}) as Promise<PortForward[]>
  try {
    const filesOnly = { allowRead: false, allowOperate: true }
    await writeRemoteAgentSettings(host, filesOnly)
    const uploaded = await invoke("deskfleet_remote_file_upload", {
      machineId, sourcePath: path, destinationDirectory: incoming,
    }) as { destinationPath: string }
    const downloaded = await invoke("deskfleet_remote_file_download", {
      machineId, sourcePath: uploaded.destinationPath, destinationDirectory: returned,
    }) as { destinationPath: string }
    assert.deepEqual(await readFile(downloaded.destinationPath), payload)
    await writeRemoteAgentSettings(consumer, filesOnly)
    const copied = await invoke("deskfleet_remote_file_copy", {
      sourceMachineId: machineId, sourcePath: uploaded.destinationPath, destinationMachineId,
      destinationDirectory: returned, conflict: "rename",
    }) as { destinationPath: string }
    assert.notEqual(copied.destinationPath, downloaded.destinationPath)
    assert.deepEqual(await readFile(copied.destinationPath), payload)
    await assert.rejects(start(), /forward TCP ports|denied|forbidden/iu)

    await writeRemoteAgentSettings(host, { ...filesOnly, allowPortForwarding: true })
    const forward = await start()
    assert.equal(forward.localHost, "127.0.0.1")
    assert.equal(forward.target.machineId, machineId)
    assert.deepEqual(await list(), [forward])
    assert.deepEqual(await worker("deskfleet_remote_port_forwards", {}), [])
    assert.deepEqual(await worker("deskfleet_remote_port_forward_stop", { id: forward.id }), { stopped: false })
    const response = await fetch(`http://127.0.0.1:${forward.localPort}/`, { signal: AbortSignal.timeout(10_000) })
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), payload)
    assert.deepEqual(await invoke("deskfleet_remote_port_forward_stop", { id: forward.id }), { stopped: true })
    assert.deepEqual(await list(), [])

    await start()
    await writeRemoteAgentSettings(host, filesOnly)
    await until(list, entries => !entries.length, "withdrawing host consent closes live MCP ports")
    console.log("Agent MCP binary handoff, WebRTC loopback forwarding, stop and host revocation passed")
  } finally {
    service.closeAllConnections()
    await service[Symbol.asyncDispose]()
    for (const target of [host, consumer]) await writeRemoteAgentSettings(target, { allowRead: false, allowOperate: false })
  }
}
