import { connect } from "node:net"
import type { Readable, Writable } from "node:stream"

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
export type AskpassRefusal = "declined" | "unattended" | "disconnected" | "refused"

export const ASKPASS_EXIT = {
  /** The user declined, or the broker refused this terminal. */
  declined: 1,
  /** No broker in the environment, or no client was attached to answer. */
  unattended: 2,
  /** A client was attached, then disconnected while the prompt was open. */
  disconnected: 3,
} as const

export interface AskpassStreams {
  output: Writable
  error: Writable
}

export interface AskpassRequest {
  terminalId: string
  prompt: string
  program: string
  argv: string[]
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
    program: env.DESKFLEET_ASKPASS_PROGRAM || "",
    argv,
  }
  let secret: string
  try {
    secret = await exchange(endpoint, token, request)
  } catch (error) {
    const refusal = error instanceof Error ? error.message as AskpassRefusal : "refused"
    // Never echo the daemon's error detail into the program's stderr verbatim;
    // it is attacker-influenced text in a credential context.
    const message = refusal === "declined" ? "declined"
      : refusal === "unattended" ? "nobody is attached to answer"
      : refusal === "disconnected" ? "the client disconnected"
      : "unavailable"
    streams.error.write(`deskfleet: could not obtain a credential (${message})\n`)
    return refusal === "unattended" ? ASKPASS_EXIT.unattended
      : refusal === "disconnected" ? ASKPASS_EXIT.disconnected
      : ASKPASS_EXIT.declined
  }
  // A credential consumer reads one line from stdout; the newline terminates it.
  streams.output.write(`${secret}\n`)
  return 0
}

function exchange(endpoint: string, token: string, request: AskpassRequest): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const socket = connect(endpoint)
    let received = ""
    let settled = false
    const finish = (error?: Error, value?: string) => {
      if (settled) return
      settled = true
      socket.destroy()
      if (error) reject(error)
      else resolve(value!)
    }
    // No idle timeout on purpose: answering is a human action that may take
    // minutes. "Nobody is there" arrives as an explicit refusal from the
    // broker (see AskpassRefusal), which is deterministic where a timer is not.
    socket.setTimeout(0)
    socket.on("error", () => finish(new Error("refused")))
    socket.on("connect", () => {
      socket.write(`${JSON.stringify({ token, ...request })}\n`)
    })
    socket.on("data", chunk => {
      received += chunk.toString("utf8")
      if (received.length > ASKPASS_MAX_BYTES) { finish(new Error("refused")); return }
      const end = received.indexOf("\n")
      if (end < 0) return
      let message: unknown
      try { message = JSON.parse(received.slice(0, end)) } catch { finish(new Error("refused")); return }
      if (!message || typeof message !== "object") { finish(new Error("refused")); return }
      const record = message as { secret?: unknown; declined?: unknown; reason?: unknown }
      if (record.declined === true) {
        const reason = typeof record.reason === "string" ? record.reason : "declined"
        finish(new Error(reason))
        return
      }
      if (typeof record.secret !== "string") { finish(new Error("refused")); return }
      finish(undefined, record.secret)
    })
    // A broker that vanishes without a verdict is still "nobody is there".
    socket.on("close", () => finish(new Error("disconnected")))
  })
}

export type { Readable }
