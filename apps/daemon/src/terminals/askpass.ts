import { ASKPASS_VARIABLES, originalAnswer, type AskpassVariable } from "./askpass-chain.ts"
import { connect } from "node:net"
import type { Writable } from "node:stream"

export const ASKPASS_ARGUMENT = "--deskfleet-askpass"
/** The helper only ever carries one short line in each direction. */
export const ASKPASS_MAX_BYTES = 64 * 1024

/**
 * Why the broker refused, so the helper can exit with a distinguishable code.
 *
 * There is deliberately no timeout among these. A human may take minutes to
 * answer, so a timer would cancel legitimate prompts; instead the broker
 * reports *that nobody is there to answer*, which is a deterministic state.
 */
export type AskpassRefusal = "declined" | "unattended" | "disconnected" | "refused" | "no-turn"

export const ASKPASS_EXIT = {
  /** The user declined the DeskFleet question. */
  declined: 1,
  /** No broker in the environment, or no client was attached to answer. */
  unattended: 2,
  /** A client was attached, then disconnected while the prompt was open. */
  disconnected: 3,
  "no-turn": 4,
  refused: 5,
} as const

export interface AskpassStreams {
  output: Writable
  error: Writable
}

export interface AskpassRequest {
  terminalId: string
  prompt: string
}

function endpointFrom(env: NodeJS.ProcessEnv): string | undefined {
  const endpoint = env.DESKFLEET_ASKPASS_ENDPOINT
  return endpoint && endpoint.length > 0 ? endpoint : undefined
}

/**
 * Ask the daemon for a credential on behalf of a program that prompted.
 *
 * Returns a process exit code. A non-zero code makes the calling program fail
 * fast with its own "no passphrase supplied" path instead of hanging on a TTY:
 * that is the required behavior when no client is attached to answer.
 */
export async function runAskpass(argv: string[], streams: AskpassStreams, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const channel = argv[0] as AskpassVariable
  if (ASKPASS_VARIABLES.includes(channel) && argv.length > 1) {
    argv = argv.slice(1)
    for (const source of ["ORIGINAL", "PARAMS"]) {
      const helper = env[`DESKFLEET_ASKPASS_${source}_${channel}`]
      if (!helper) continue
      const result = await originalAnswer(helper, argv[0]!, env, env[channel] ?? "")
        .catch(() => ({ reason: "unavailable" }))
      if ("answer" in result) {
        streams.output.write(result.answer + "\n")
        return 0
      }
      streams.error.write(`deskfleet: ${source.toLowerCase()} helper ${result.reason}\n`)
    }
  }
  const endpoint = endpointFrom(env)
  const terminalId = env.DESKFLEET_ASKPASS_TERMINAL
  const token = env.DESKFLEET_ASKPASS_TOKEN
  if (!endpoint || !terminalId || !token) {
    streams.error.write("deskfleet: no credential broker is attached\n")
    return ASKPASS_EXIT.unattended
  }
  const request: AskpassRequest = {
    terminalId,
    prompt: argv.join(" "),
  }
  try {
    await exchange(endpoint, token, request, secret => new Promise<void>((resolve, reject) => {
      streams.output.write(secret + "\n", error => error ? reject(error) : resolve())
    }))
  } catch (error) {
    const refusal = error instanceof Error ? error.message as AskpassRefusal : "refused"
    // Never echo the daemon's error detail into the program's stderr verbatim;
    // it is attacker-influenced text in a credential context.
    const message = refusal === "declined" ? "declined"
      : refusal === "unattended" ? "nobody is attached to answer"
      : refusal === "disconnected" ? "the client disconnected"
      : refusal === "no-turn" ? "no live agent turn"
      : "unavailable"
    streams.error.write(`deskfleet: could not obtain a credential (${message})\n`)
    return Object.hasOwn(ASKPASS_EXIT, refusal) ? ASKPASS_EXIT[refusal] : ASKPASS_EXIT.refused
  }
  return 0
}

function exchange(endpoint: string, token: string, request: AskpassRequest, deliver: (secret: string) => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const socket = connect(endpoint)
    let received = ""
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (error) reject(error)
      else resolve()
    }
    // No idle timeout on purpose: answering is a human action that may take
    // minutes. "Nobody is there" arrives as an explicit refusal from the
    // broker (see AskpassRefusal), which is deterministic where a timer is not.
    socket.setTimeout(0)
    socket.on("error", () => finish(new Error("refused")))
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ token, ...request })}\n`)
    })
    socket.setEncoding("utf8")
    socket.on("data", chunk => {
      received += chunk
      if (Buffer.byteLength(received) > ASKPASS_MAX_BYTES) { finish(new Error("refused")); return }
      const end = received.indexOf("\n")
      if (end < 0) return
      let message: unknown
      try { message = JSON.parse(received.slice(0, end)) } catch { finish(new Error("refused")); return }
      if (!message || typeof message !== "object") { finish(new Error("refused")); return }
      const record = message as { secret?: unknown; declined?: unknown; reason?: unknown }
      if (record.declined === true) {
        const reason = typeof record.reason === "string" ? record.reason : "declined"
        if (reason === "declined") socket.end("received\n", () => finish(new Error(reason)))
        else finish(new Error(reason))
        return
      }
      if (typeof record.secret !== "string") { finish(new Error("refused")); return }
      socket.removeAllListeners("data")
      void deliver(record.secret).then(() => socket.end("received\n", () => finish()), () => finish(new Error("refused")))
    })
    // A broker that vanishes without a verdict is still "nobody is there".
    socket.on("close", () => finish(new Error("disconnected")))
  })
}
