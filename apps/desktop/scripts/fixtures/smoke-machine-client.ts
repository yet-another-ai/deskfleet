import type { DaemonEvent } from "@deskfleet/protocol/control"
import { DaemonClient } from "../../src/main/daemon-client.ts"
import { installDesktopMediaIpc } from "../../src/main/desktop-media.ts"
import type { ConnectMedia } from "../../src/main/desktop-media-controller.ts"

type Response = { event: DaemonEvent } | { id: number; result?: unknown; error?: string }
const pending = new Map<number, ReturnType<typeof Promise.withResolvers<unknown>>>()
let nextId = 0

export function requestMachine(method: string, params: unknown) {
  const id = ++nextId
  const request = Promise.withResolvers<unknown>()
  pending.set(id, request)
  process.send!({ machine: { id, method, params } })
  return request.promise
}

/** The monitor observes the real host lifetime. Only resource requests use the test registration. */
export function installSmokeMachine(connect?: ConnectMedia) {
  installDesktopMediaIpc(undefined, connect ?? (async (emit, disconnected) => {
    const receive = ({ machine }: { machine?: Response }) => {
      if (!machine) return
      if ("event" in machine) return emit(machine.event)
      const request = pending.get(machine.id)
      pending.delete(machine.id)
      if (machine.error) request?.reject(new Error(machine.error))
      else request?.resolve(machine.result)
    }
    const monitor = await DaemonClient.connect(emit, error => {
      process.off("message", receive)
      for (const request of pending.values()) request.reject(error)
      pending.clear()
      disconnected(error)
    })
    process.on("message", receive)
    return {
      info: monitor.info,
      get closed() { return monitor.closed },
      close: () => monitor.close(),
      call: requestMachine as DaemonClient["call"],
    }
  }))
}
