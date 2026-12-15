import { ipcMain } from "electron"
import { hostname } from "node:os"
import type { MachineFixtureEvent } from "../../../daemon/src/fixtures/machine-caller.ts"
import { DaemonClient } from "../../src/main/core/daemon-client.ts"
import { DocumentScope, isMainRendererSender } from "../../src/main/core/ipc.ts"

type Response = { event: MachineFixtureEvent } | { id: number; result?: unknown; error?: string }
interface Connection {
  info: DaemonClient["info"]
  call(method: string, params: unknown): Promise<unknown>
  close(): void
}
type Connect = (emit: (event: MachineFixtureEvent) => void, disconnected: () => void) => Promise<Connection>

/** The monitor observes host lifetime. Only the parent smoke runner serves resource requests. */
const connectParent: Connect = async (emit, disconnected) => {
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
  let nextId = 0
  const receive = ({ machine }: { machine?: Response }) => {
    if (!machine) return
    if ("event" in machine) return emit(machine.event)
    const request = pending.get(machine.id)
    pending.delete(machine.id)
    if (machine.error) request?.reject(new Error(machine.error))
    else request?.resolve(machine.result)
  }
  const monitor = await DaemonClient.connect(() => {}, error => {
    process.off("message", receive)
    for (const request of pending.values()) request.reject(error)
    pending.clear()
    disconnected()
  })
  process.on("message", receive)
  return {
    info: monitor.info,
    close: () => monitor.close(),
    call(method, params) {
      const id = ++nextId
      const request = Promise.withResolvers<unknown>()
      pending.set(id, request)
      process.send!({ machine: { id, method, params } })
      return request.promise
    },
  }
}

export function installSmokeMachine(connect: Connect = connectParent) {
  const scope = new DocumentScope<Promise<Connection>>({
    create: contents => connect(event => {
      if (!contents.isDestroyed()) contents.send("smoke:machine", event)
    }, () => scope.retire(contents)),
    dispose: async pending => { (await pending.catch(() => undefined))?.close() },
  })
  ipcMain.handle("smoke:machine", async (event, method: string, params: unknown) => {
    if (!isMainRendererSender(event)) throw new Error("Unexpected smoke caller")
    const pending = scope.ensure(event.sender)
    const connection = await pending.catch(error => {
      if (scope.isCurrent(event.sender, pending)) scope.retire(event.sender)
      if (method !== "target") throw error
      return undefined
    })
    if (method === "target") return {
      id: "local-daemon", name: hostname(), platform: process.platform,
      online: !!connection, desktop: false, ...connection?.info,
    }
    return connection!.call(method, params)
  })
}
