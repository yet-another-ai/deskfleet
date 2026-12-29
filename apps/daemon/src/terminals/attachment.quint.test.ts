import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { NativeTerminal } from "@deskfleet/native"
import type { TerminalMessage } from "@deskfleet/protocol/terminal"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { TerminalChannel } from "./channel.ts"
import { TerminalSessions } from "./terminals.ts"

interface ViewerState {
  closed: boolean
  in_attached: boolean
  resizing: boolean
  evicted_during_resize: boolean
  notified_during_resize: boolean
  evictions: number
  evicted_before_ack: boolean
}

interface Step {
  op: string
  who: number
  ack_offset: number
  owner: number
  end: number
  replay_end: number
  sent: number
  consumed: number
  ready: boolean
  exited: boolean
  exit_seen: boolean
  viewers: Record<string, ViewerState>
}

type NativeEvent = Awaited<ReturnType<NativeTerminal["nextEvent"]>>

function gate() {
  let resolve!: () => void
  let reject!: (error: Error) => void
  const promise = new Promise<void>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => setTimeout(resolve, 2))
  }
}

class ReplayTerminal {
  readonly events: NativeEvent[] = []
  readonly resizeGates = new Map<number, ReturnType<typeof gate>>()
  waiting: ((event: NativeEvent) => void) | undefined
  closed = false

  emit(event: NativeEvent): void {
    if (this.waiting) {
      const resolve = this.waiting
      this.waiting = undefined
      resolve(event)
    } else this.events.push(event)
  }

  async nextEvent(): Promise<NativeEvent> {
    if (this.events.length) return this.events.shift()!
    return new Promise(resolve => { this.waiting = resolve })
  }

  async write(_data: Buffer): Promise<void> {}

  async resize(cols: number, _rows: number): Promise<void> {
    const who = cols - 80
    const pending = gate()
    this.resizeGates.set(who, pending)
    try {
      await pending.promise
    } finally {
      if (this.resizeGates.get(who) === pending) this.resizeGates.delete(who)
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.emit({ kind: "exit", exitCode: 0 })
    this.emit(null)
  }
}

for (const { file, steps } of quintTraces<Step>("daemon_terminal_attachment")) {
  test(`Quint terminal attachment ${file}`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "df-term-quint-"))
    const pty = new ReplayTerminal()
    const sessions = new TerminalSessions({ directory, factory: async () => pty as unknown as NativeTerminal })
    await sessions.init()
    const terminal = await sessions.dial({ mode: "create", terminalId: randomUUID(), cols: 80, rows: 24 })

    const makeViewer = () => {
      const messages: TerminalMessage[] = []
      const errors: unknown[] = []
      let nextId = 0
      let inFlightAttachId: number | undefined
      let inFlightAttachPromise: Promise<unknown> | undefined
      let evictedBeforeAck = false
      let currentSent = 0
      let currentReady = false
      let currentExit = false
      const channel = new TerminalChannel(
        sessions,
        async text => {
          const message = JSON.parse(text) as TerminalMessage
          messages.push(message)
          if ("event" in message) {
            if (message.event.kind === "reset") {
              currentSent = 0
              currentReady = false
              currentExit = false
            } else if (message.event.kind === "output") {
              currentSent = message.event.offset
            } else if (message.event.kind === "ready") {
              currentReady = true
            } else if (message.event.kind === "exit") {
              currentExit = true
            } else if (message.event.kind === "evicted" && inFlightAttachId !== undefined) {
              // Eviction for a fresh in-flight attach must never arrive before its reply.
              const replied = messages.some(entry => "id" in entry && entry.id === inFlightAttachId)
              if (!replied) evictedBeforeAck = true
            }
          }
        },
        error => errors.push(error),
        id => id === terminal.id,
      )

      const sendRequest = (method: string, params: Record<string, unknown>) => {
        const id = ++nextId
        const done = channel.receive(Buffer.from(JSON.stringify({ id, method, params })), true).then(() => {
          const reply = messages.findLast(message => "id" in message && message.id === id)
          return reply && "id" in reply ? reply : undefined
        })
        return { id, done }
      }

      const startAttach = (withResize: boolean, who: number, wasAttached: boolean) => {
        const params = withResize
          ? { sessionId: terminal.id, cols: 80 + who, rows: 24 }
          : { sessionId: terminal.id }
        const req = sendRequest("attach", params)
        if (withResize && !wasAttached) inFlightAttachId = req.id
        inFlightAttachPromise = req.done.finally(() => {
          if (inFlightAttachId === req.id) inFlightAttachId = undefined
        })
        return inFlightAttachPromise
      }

      const finishAttach = async () => {
        const pending = inFlightAttachPromise
        inFlightAttachPromise = undefined
        await pending
      }

      const evictions = () => messages.filter(message => "event" in message && message.event.kind === "evicted").length

      return {
        channel,
        messages,
        errors,
        sendRequest,
        startAttach,
        finishAttach,
        evictions,
        evictedBeforeAck: () => evictedBeforeAck,
        stream: () => ({ sent: currentSent, ready: currentReady, exit: currentExit }),
      }
    }

    const viewers = new Map<number, ReturnType<typeof makeViewer>>([
      [1, makeViewer()],
      [2, makeViewer()],
    ])

    try {
      for (const [index, step] of steps.entries()) {
        const label = `${file} step ${index + 1} (${step.op})`
        const viewer = step.who ? viewers.get(step.who)! : undefined

        switch (step.op) {
          case "attach": {
            await viewer!.startAttach(false, step.who, false)
            break
          }
          case "attach_resize": {
            const wasAttached = step.viewers[String(step.who)]!.in_attached
            const willResize = !step.exited
            const pending = viewer!.startAttach(true, step.who, wasAttached)
            if (willResize) {
              await until(() => pty.resizeGates.has(step.who), `${label} resize start`)
            } else {
              await pending
            }
            break
          }
          case "finish_resize_ok": {
            const pending = pty.resizeGates.get(step.who)
            assert.ok(pending, `${label}: expected in-flight resize gate`)
            pending.resolve()
            await viewer!.finishAttach()
            break
          }
          case "finish_resize_fail": {
            const pending = pty.resizeGates.get(step.who)
            assert.ok(pending, `${label}: expected in-flight resize gate`)
            pending.reject(new Error("simulated resize failure"))
            await viewer!.finishAttach()
            break
          }
          case "release": {
            await viewer!.sendRequest("detach", { sessionId: terminal.id }).done
            break
          }
          case "close": {
            viewer!.channel.close()
            break
          }
          case "output": {
            pty.emit({ kind: "data", data: Buffer.from("x") })
            await until(() => sessions.snapshot(terminal.id).end === step.end, `${label} output persisted`)
            break
          }
          case "ack": {
            await viewer!.channel.receive(Buffer.from(JSON.stringify({ ack: { sessionId: terminal.id, offset: step.ack_offset } })), true)
            break
          }
          case "terminal_exit": {
            pty.emit({ kind: "exit", exitCode: 0 })
            pty.emit(null)
            await until(() => sessions.snapshot(terminal.id).summary.status === "exited", `${label} exit persisted`)
            break
          }
          default:
            throw new Error(`Unknown Quint terminal attachment op: ${step.op}`)
        }

        // Wait for async #pump / #evict messages to settle before comparing state.
        for (const id of [1, 2]) {
          const expected = step.viewers[String(id)]!
          const actual = viewers.get(id)!
          await until(() => actual.evictions() >= expected.evictions, `${label} viewer ${id} evictions`)
          assert.equal(actual.evictions(), expected.evictions, `${label}: viewer ${id} eviction count`)
          assert.equal(actual.evictedBeforeAck(), false, `${label}: viewer ${id} evicted before attach ack`)
          assert.deepEqual(actual.errors, [], `${label}: viewer ${id} unexpected channel errors`)
        }

        if (step.owner !== 0 && step.viewers[String(step.owner)]!.in_attached) {
          const active = viewers.get(step.owner)!
          await until(
            () => {
              const stream = active.stream()
              return stream.sent === step.sent && stream.ready === step.ready && stream.exit === step.exit_seen
            },
            `${label} owner ${step.owner} stream state`,
          )
        }
      }

      // End-of-trace exclusivity check: only the attached owner may control the PTY.
      for (const id of [1, 2]) {
        const expected = steps.at(-1)!.viewers[String(id)]!
        if (expected.closed || expected.resizing) continue
        const viewer = viewers.get(id)!
        const reply = await viewer.sendRequest("input", { sessionId: terminal.id, data: Buffer.from("a").toString("base64") }).done
        if (expected.in_attached) {
          if (steps.at(-1)!.exited) assert.match(reply?.error ?? "", /not running/u)
          else assert.equal(reply?.error, undefined, `${file}: attached owner ${id} input should succeed`)
        } else {
          assert.match(reply?.error ?? "", /Attach to the terminal/u, `${file}: displaced viewer ${id} must be rejected`)
        }
      }
    } finally {
      for (const pending of pty.resizeGates.values()) pending.resolve()
      for (const viewer of viewers.values()) viewer.channel.close()
      await sessions.close()
      await rm(directory, { recursive: true, force: true })
    }
  })
}
