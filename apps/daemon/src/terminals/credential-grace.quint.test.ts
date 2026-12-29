import assert from "node:assert/strict"
import { createConnection, type Socket } from "node:net"
import test from "node:test"
import type { AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { quintTraces } from "../../../../scripts/quint-traces.ts"
import { CredentialBroker, type CredentialClients, type CredentialJournal } from "./credential-broker.ts"

interface Step {
  op: string
  grace_enabled: boolean
  initial_attached: boolean
  client_attached: boolean
  initially_attached: boolean
  phase: string
  journal: string
  elicitation_assigned: boolean
  commit_in_flight: boolean
  cancel_queued: boolean
  timer_armed: boolean
  timer_refusal: string
  helper_open: boolean
  outcome: string
}

function gate<T = void>() {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

const realSetTimeout = globalThis.setTimeout

async function until(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`)
    await new Promise(resolve => realSetTimeout(resolve, 1))
  }
}

for (const { file, steps } of quintTraces<Step>("daemon_credential_grace")) {
  test(`Quint credential grace ${file}`, async t => {
    const first = steps[0]!
    const graceMs = first.grace_enabled ? 1_000 : 0

    let attached = first.initial_attached
    const listeners = new Set<(sessionId: string) => void>()
    const clients: CredentialClients = {
      attached: () => attached,
      onChange: listener => {
        listeners.add(listener)
        return () => { listeners.delete(listener) }
      },
    }
    const setAttached = (value: boolean) => {
      attached = value
      for (const listener of listeners) listener("s1")
    }

    let queue: Promise<void> = Promise.resolve()
    let elicitation: AgentElicitation | undefined
    let idGate: ReturnType<typeof gate<string>> | undefined
    let commitGate: ReturnType<typeof gate<void>> | undefined
    let cancelGate: ReturnType<typeof gate<void>> | undefined

    const journal: CredentialJournal = {
      id: async () => {
        idGate = gate<string>()
        return idGate.promise
      },
      runtime: async () => ({
        session: { id: "s1", lifecycle: "ready", archiveState: "active" },
        turns: [{ id: "3", state: "running", runGeneration: 1 }],
        elicitations: elicitation ? [elicitation] : [],
      }) as unknown as AgentSnapshot,
      serial: async (_sessionId, action) => {
        const previous = queue
        let release!: () => void
        queue = new Promise<void>(resolve => { release = resolve })
        await previous
        try { return await action() }
        finally { release() }
      },
      commit: async (_snapshot, changes) => {
        const row = changes.elicitations?.[0]
        if (!row) return
        if (row.state === "pending") {
          commitGate = gate<void>()
          await commitGate.promise
          elicitation = row
        } else if (row.state === "cancelled") {
          cancelGate = gate<void>()
          await cancelGate.promise
          elicitation = row
        }
      },
      event: (_sessionId, _kind, payload) => ({ payload }) as unknown as AgentEventDraft,
    }

    const broker = new CredentialBroker(journal, clients, { disconnectGraceMs: graceMs })
    broker.register("term-1", {
      sessionId: "s1",
      providerSessionId: () => "provider-1",
      turnId: () => "3",
      operation: "git push",
      program: "ssh",
    })
    const env = await broker.environment("term-1")

    let helperSocket: Socket | undefined
    let helperClosed = false
    let helperReply: { secret?: string; declined?: boolean; reason?: string } | undefined

    const connectHelper = async () => {
      const socket = createConnection(env.DESKFLEET_ASKPASS_ENDPOINT!)
      helperSocket = socket
      socket.setEncoding("utf8")
      let buffer = ""
      socket.on("data", chunk => {
        buffer += chunk
        const newline = buffer.indexOf("\n")
        if (newline < 0) return
        helperReply = JSON.parse(buffer.slice(0, newline)) as { secret?: string; declined?: boolean; reason?: string }
        if (helperReply.secret !== undefined || helperReply.reason === "declined") {
          socket.write("received\n")
        }
      })
      socket.on("close", () => { helperClosed = true })
      await new Promise<void>((resolve, reject) => {
        socket.once("connect", resolve)
        socket.once("error", reject)
      })
      socket.write(`${JSON.stringify({
        terminalId: "term-1",
        token: env.DESKFLEET_ASKPASS_TOKEN,
        prompt: "Enter passphrase:",
      })}\n`)
    }

    const actualJournal = () => elicitation?.state ?? "none"

    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
      for (const [index, step] of steps.entries()) {
        const label = `${file} step ${index + 1} (${step.op})`
        switch (step.op) {
          case "start_request": {
            await connectHelper()
            if (step.phase === "settled") {
              await until(() => helperReply !== undefined, `${label} immediate refusal`)
            } else {
              await until(() => idGate !== undefined, `${label} journal.id pause`)
            }
            break
          }
          case "journal_allocate_id": {
            assert.ok(idGate, `${label}: expected idGate`)
            const pendingId = idGate
            idGate = undefined
            pendingId.resolve("elic-1")
            await until(() => commitGate !== undefined, `${label} journal.commit pause`)
            break
          }
          case "journal_commit_done":
          case "journal_commit_after_settle": {
            assert.ok(commitGate, `${label}: expected commitGate`)
            const pendingCommit = commitGate
            commitGate = undefined
            pendingCommit.resolve()
            await until(() => elicitation?.state === "pending", `${label} pending committed`)
            if (step.cancel_queued) {
              await until(() => cancelGate !== undefined, `${label} queued cancel ready`)
            }
            break
          }
          case "journal_fail": {
            if (commitGate) {
              const pending = commitGate
              commitGate = undefined
              pending.reject(new Error("commit failed"))
            } else if (idGate) {
              const pending = idGate
              idGate = undefined
              pending.reject(new Error("id failed"))
            } else {
              assert.fail(`${label}: no active journal gate to fail`)
            }
            await until(() => helperReply !== undefined, `${label} refused reply`)
            break
          }
          case "run_cancel_commit": {
            if (cancelGate) {
              const pendingCancel = cancelGate
              cancelGate = undefined
              pendingCancel.resolve()
              await until(() => elicitation?.state === "cancelled", `${label} cancelled committed`)
            } else {
              // Cancellation ran after a failed commit where no pending row existed in the journal.
              await new Promise(resolve => setImmediate(resolve))
            }
            break
          }
          case "client_attach": {
            setAttached(true)
            await new Promise(resolve => setImmediate(resolve))
            break
          }
          case "client_detach": {
            setAttached(false)
            break
          }
          case "grace_timeout": {
            t.mock.timers.tick(graceMs)
            break
          }
          case "answer_accept":
          case "answer_decline": {
            const accepted = step.op === "answer_accept"
            const delivered = await broker.answer("elic-1", accepted ? "top-secret" : undefined)
            assert.equal(delivered, true, `${label}: answer must deliver to waiting helper`)
            // Mirrors AgentElicitations.respond marking the committed row resolved.
            elicitation = { ...elicitation!, state: "resolved" }
            break
          }
          case "helper_close": {
            helperSocket?.destroy()
            await until(() => helperClosed, `${label} helper socket closed`)
            if (step.cancel_queued && !step.commit_in_flight && elicitation?.state === "pending") {
              await until(() => cancelGate !== undefined, `${label} broker cancel queued after helper close`)
            } else {
              for (let i = 0; i < 10; i++) await new Promise(resolve => setImmediate(resolve))
            }
            break
          }
          default:
            throw new Error(`Unknown Quint credential grace op: ${step.op}`)
        }

        assert.equal(actualJournal(), step.journal, `${label}: journal state mismatch`)

        if (step.outcome && step.outcome !== "helper_closed") {
          await until(() => helperReply !== undefined, `${label} helper reply`)
          if (step.outcome === "secret") assert.equal(helperReply?.secret, "top-secret", `${label}: expected secret`)
          else assert.equal(helperReply?.reason, step.outcome, `${label}: refusal reason mismatch`)
        }
      }

      // Once settled, late answers must never succeed.
      if (steps.at(-1)!.phase === "settled") {
        assert.equal(await broker.answer("elic-1", "late"), false, `${file}: late answer must fail`)
      }
    } finally {
      t.mock.timers.reset()
      idGate?.reject(new Error("cleanup"))
      commitGate?.reject(new Error("cleanup"))
      cancelGate?.resolve()
      helperSocket?.destroy()
      await broker.close()
    }
  })
}
