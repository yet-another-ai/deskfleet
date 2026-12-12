import type { ChildProcess } from "node:child_process"
import { createMachineFixture } from "../../../daemon/src/fixtures/machine-caller.ts"

/** Only the spawned smoke process can use this registration. Discovery remains host-only. */
export function serveSmokeMachine(child: ChildProcess, daemon: Parameters<typeof createMachineFixture>[0]) {
  const send = (message: unknown) => {
    if (child.connected) child.send({ machine: message })
  }
  const machine = createMachineFixture(daemon, event => send({ event }))
  child.on("message", async ({ machine: request }: { machine?: { id: number; method: string; params: unknown } }) => {
    if (!request) return
    const { id, method, params } = request
    try {
      const result = await machine.dispatch(method, params)
      send({ id, result })
    } catch (error) {
      send({ id, error: error instanceof Error ? error.message : String(error) })
    }
  })
  return machine.close
}
