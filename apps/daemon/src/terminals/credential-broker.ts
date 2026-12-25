import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import type { Duplex as Socket } from "node:stream"
import { credentialProgramName } from "./credential-operation.ts"
import { listenCredentialPipe } from "./credential-pipe.ts"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { buildCredentialRequest, classifyCredentialPrompt, type CredentialRequestMeta } from "@deskfleet/protocol/agent-credential"
import { ASKPASS_MAX_BYTES, type AskpassRefusal } from "./askpass.ts"

/** The subset of the Agent journal the broker needs, so tests need no native store. */
export interface CredentialJournal {
  id(): Promise<string>
  runtime(sessionId: string, options: { turnId?: string; elicitationId?: string }): Promise<AgentSnapshot>
  serial<T>(sessionId: string, action: () => Promise<T>): Promise<T>
  commit(snapshot: AgentSnapshot, changes: { elicitations?: AgentElicitation[]; events?: AgentEventDraft[] }): Promise<unknown>
  event(sessionId: string, kind: "elicitation", payload: AgentElicitation, context?: Partial<AgentEventDraft>): AgentEventDraft
}

/**
 * Whether any client is attached to a Session and could answer a question.
 *
 * This is the broker's liveness signal, and it is required rather than
 * optional: a prompt nobody can answer must fail the program fast instead of
 * blocking its PTY, and that decision needs a real answer, never a default.
 */
export interface CredentialClients {
  attached(sessionId: string): boolean
  onChange(listener: (sessionId: string) => void): () => void
}

export interface CredentialTerminalContext {
  sessionId: string
  providerSessionId: () => string | undefined
  turnId: () => string | undefined
  toolCallId?: () => string | undefined
  machineId?: () => string | undefined
  teamId?: () => string | undefined
  /** A command label used when the prompting program cannot be identified. */
  operation: string
  /**
   * The command this terminal was spawned with. The broker treats this as the
   * prompting program's identity; it never trusts the helper's own claim,
   * because any process inside the terminal can set that environment variable.
   */
  program?: string
}

export interface CredentialResult {
  secret?: string
  refusal?: AskpassRefusal
}

interface Pending {
  elicitationId: string
  identity: string
  sessionId: string
  sockets: Set<Socket>
  settled: boolean
}

interface Attachment {
  token: string
  program: string
}

/** Credential prompts from a program are durable questions, never auto-answered. */
export class CredentialBroker {
  readonly #journal: CredentialJournal
  readonly #clients: CredentialClients
  readonly #terminals = new Map<string, CredentialTerminalContext>()
  readonly #attachments = new Map<string, Attachment>()
  readonly #pending = new Map<string, Pending>()
  readonly #byElicitation = new Map<string, Pending>()
  readonly #sockets = new Set<Socket>()
  readonly #unsubscribe: () => void
  #server: Server | undefined
  #closePipe?: () => Promise<void>
  #directory: string | undefined
  #endpoint: string | undefined
  #starting: Promise<string> | undefined
  #closed = false

  constructor(journal: CredentialJournal, clients: CredentialClients) {
    this.#journal = journal
    this.#clients = clients
    // A client that goes away while a prompt is open is the deterministic
    // "nobody is there" case: fail those prompts at once rather than on a timer.
    this.#unsubscribe = clients.onChange(sessionId => this.#clientsChanged(sessionId))
  }

  register(terminalId: string, context: CredentialTerminalContext): void {
    this.#terminals.set(terminalId, context)
  }

  unregister(terminalId: string): void {
    this.#terminals.delete(terminalId)
    this.#attachments.delete(terminalId)
    for (const pending of [...this.#pending.values()]) {
      if (pending.identity.startsWith(`${terminalId}\u0000`)) this.#settle(pending, { refusal: "refused" })
    }
  }

  #clientsChanged(sessionId: string): void {
    if (this.#clients.attached(sessionId)) return
    for (const pending of [...this.#pending.values()]) {
      if (pending.sessionId === sessionId) this.#settle(pending, { refusal: "disconnected" })
    }
  }

  /**
   * Child environment that routes credential prompts here.
   *
   * The token is per child, not per broker: a shared token would let any
   * process inside any agent terminal raise arbitrary-text questions that look
   * like legitimate DeskFleet prompts. The token also binds the prompt to this
   * terminal's recorded program identity.
   *
   * `SSH_ASKPASS_REQUIRE=force` is set only because this broker can actually
   * answer: a DeskFleet client is the UI. Without an attached client the helper
   * exits non-zero, so programs fail fast rather than hang on a TTY.
   */
  async environment(terminalId: string): Promise<Record<string, string>> {
    const endpoint = await this.#listen()
    if (this.#closed) throw new Error("Credential broker is closed")
    const program = credentialProgramName(this.#terminals.get(terminalId)?.program)
    const token = randomBytes(32).toString("hex")
    this.#attachments.set(terminalId, { token, program })
    return {
      SSH_ASKPASS_REQUIRE: "force",
      DESKFLEET_ASKPASS_ENDPOINT: endpoint,
      DESKFLEET_ASKPASS_TOKEN: token,
      DESKFLEET_ASKPASS_TERMINAL: terminalId,
      DESKFLEET_ASKPASS_PROGRAM: program,
    }
  }

  #listen(): Promise<string> {
    return this.#starting ??= (async () => {
      if (this.#closed) throw new Error("Credential broker is closed")
      if (process.platform === "win32") {
        const endpoint = String.raw`\\.\pipe\deskfleet-askpass-${randomUUID()}`
        this.#closePipe = await listenCredentialPipe(endpoint, socket => this.#accept(socket))
        this.#endpoint = endpoint
        return endpoint
      }
      const directory = await mkdtemp(join(tmpdir(), "df-askpass-"))
      const endpoint = join(directory, "a.sock")
      const server = createServer(socket => this.#accept(socket))
      try {
        await new Promise<void>((resolve, reject) => {
          server.once("error", reject)
          server.listen(endpoint, resolve)
        })
        await chmod(endpoint, 0o600)
      } catch (error) {
        if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()))
        await rm(directory, { recursive: true, force: true })
        throw error
      }
      this.#directory = directory
      this.#server = server
      this.#endpoint = endpoint
      return endpoint
    })().catch(error => {
      this.#starting = undefined
      throw error
    })
  }

  #accept(socket: Socket): void {
    if (this.#closed) { socket.destroy(); return }
    this.#sockets.add(socket)
    socket.on("error", () => {})
    socket.on("close", () => this.#sockets.delete(socket))
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("data", chunk => {
      buffer += chunk
      if (Buffer.byteLength(buffer) > ASKPASS_MAX_BYTES) { socket.destroy(); return }
      const end = buffer.indexOf("\n")
      if (end < 0) return
      const line = buffer.slice(0, end)
      buffer = ""
      socket.removeAllListeners("data")
      socket.on("data", () => {})
      void this.#handle(socket, line)
    })
  }

  async #handle(socket: Socket, line: string): Promise<void> {
    let message: unknown
    try { message = JSON.parse(line) } catch { socket.destroy(); return }
    if (!message || typeof message !== "object") { socket.destroy(); return }
    const record = message as { token?: unknown; terminalId?: unknown; prompt?: unknown }
    const terminalId = typeof record.terminalId === "string" ? record.terminalId : ""
    const context = this.#terminals.get(terminalId)
    const attachment = this.#attachments.get(terminalId)
    // Compare against this terminal's own token, so a token lifted from one
    // child cannot raise questions in the name of another.
    const token = typeof record.token === "string" ? Buffer.from(record.token) : undefined
    const expected = attachment ? Buffer.from(attachment.token) : undefined
    if (!token || !attachment || !expected || token.length !== expected.length || !timingSafeEqual(token, expected)) {
      this.#refuse(socket, "refused")
      return
    }
    if (!context) { this.#refuse(socket, "refused"); return }
    const prompt = typeof record.prompt === "string" ? record.prompt : ""
    try {
      await this.#request(socket, terminalId, context, prompt, attachment.program)
    } catch {
      this.#refuse(socket, "refused")
    }
  }

  #refuse(socket: Socket, reason: AskpassRefusal): void {
    socket.end(`${JSON.stringify({ declined: true, reason })}\n`)
  }

  async #request(socket: Socket, terminalId: string, context: CredentialTerminalContext, prompt: string, program: string): Promise<void> {
    const turnId = context.turnId()
    if (!turnId || !/^[1-9]\d*$/u.test(turnId)) return this.#refuse(socket, "no-turn")
    const identity = `${terminalId}\u0000${JSON.stringify([program, prompt.trim(), turnId])}`
    const existing = this.#pending.get(identity)
    if (existing) return this.#join(existing, socket)
    if (!this.#clients.attached(context.sessionId)) return this.#refuse(socket, "unattended")
    const providerSessionId = context.providerSessionId()
    if (!providerSessionId) return this.#refuse(socket, "no-turn")
    const requestId = randomUUID()
    const meta: CredentialRequestMeta = {
      requestId,
      terminalId,
      program,
      operation: context.operation,
      kind: classifyCredentialPrompt(prompt),
      ...(turnId ? { turnId } : {}),
      ...(context.toolCallId?.() ? { toolCallId: context.toolCallId()! } : {}),
      ...(context.machineId?.() ? { machineId: context.machineId()! } : {}),
      ...(context.teamId?.() ? { teamId: context.teamId()! } : {}),
    }
    const request = buildCredentialRequest({ providerSessionId, prompt, meta })
    // Reserve the identity before allocating an asynchronous journal ID.
    const pending: Pending = { elicitationId: "", identity, sessionId: context.sessionId, sockets: new Set(), settled: false }
    this.#pending.set(identity, pending)
    this.#join(pending, socket)
    try {
      await this.#journal.serial(context.sessionId, async () => {
        const snapshot = await this.#journal.runtime(context.sessionId, { turnId })
        const turn = snapshot.turns.find(row => row.id === turnId)
        if (pending.settled) return
        if (context.turnId() !== turnId || !turn || !["starting", "running"].includes(turn.state)
          || !Number.isSafeInteger(turn.runGeneration) || turn.runGeneration <= 0
          || snapshot.session.lifecycle !== "ready" || snapshot.session.archiveState !== "active") {
          this.#settle(pending, { refusal: "no-turn" })
          return
        }
        const elicitationId = await this.#journal.id()
        if (pending.settled) return
        pending.elicitationId = elicitationId
        this.#byElicitation.set(elicitationId, pending)
        const row: AgentElicitation = {
          id: elicitationId, sessionId: context.sessionId, runGeneration: turn.runGeneration,
          turnId, request, state: "pending", createdAt: new Date().toISOString(),
        }
        await this.#journal.commit(snapshot, {
          elicitations: [row],
          events: [this.#journal.event(context.sessionId, "elicitation", row, { turnId, runGeneration: turn.runGeneration })],
        })
      })
    } catch {
      this.#settle(pending, { refusal: "refused" })
    }
    // A client may have gone away while the question was being journaled.
    if (!this.#clients.attached(context.sessionId)) this.#settle(pending, { refusal: "disconnected" })
  }

  #join(pending: Pending, socket: Socket): void {
    pending.sockets.add(socket)
    socket.once("close", () => {
      pending.sockets.delete(socket)
      if (!pending.sockets.size) void this.#settle(pending, { refusal: "disconnected" })
    })
  }

  async answer(elicitationId: string, secret: string | undefined): Promise<boolean> {
    const pending = this.#byElicitation.get(elicitationId)
    if (!pending) return false
    return this.#settle(pending, secret === undefined ? { refusal: "declined" } : { secret }, true)
  }

  async #settle(pending: Pending, result: CredentialResult, acknowledge = false): Promise<boolean> {
    if (pending.settled) return false
    pending.settled = true
    this.#pending.delete(pending.identity)
    this.#byElicitation.delete(pending.elicitationId)
    if (!acknowledge && pending.elicitationId) {
      // A disconnect may race the initial commit. Queue cancellation behind it.
      void this.#journal.serial(pending.sessionId, async () => {
        const snapshot = await this.#journal.runtime(pending.sessionId, { elicitationId: pending.elicitationId })
        const previous = snapshot.elicitations.find(row => row.id === pending.elicitationId)
        if (previous?.state !== "pending") return
        const row: AgentElicitation = { ...previous, state: "cancelled", response: { action: "cancel" }, resolvedAt: new Date().toISOString() }
        await this.#journal.commit(snapshot, {
          elicitations: [row], events: [this.#journal.event(pending.sessionId, "elicitation", row)],
        })
      }).catch(error => console.error("Could not cancel a credential question", error))
    }
    const line = JSON.stringify(result.secret === undefined ? { declined: true, reason: result.refusal } : result) + "\n"
    const deliveries = [...pending.sockets].map(socket => {
      if (socket.destroyed || !socket.writable) return false
      if (!acknowledge) { socket.end(line); return false }
      return new Promise<boolean>(resolve => {
        // This bounds only the local receipt handshake after the human has answered.
        const deadline = setTimeout(() => socket.destroy(), 3000).unref()
        let receipt = ""
        socket.on("data", bytes => {
          receipt += bytes.toString("ascii")
          if (receipt === "received\n") resolve(true)
          if (receipt.includes("\n") || receipt.length >= 9) socket.end()
        })
        socket.once("close", () => { clearTimeout(deadline); resolve(false) })
        socket.write(line)
      })
    })
    return (await Promise.all(deliveries)).some(Boolean)
  }

  get endpoint(): string | undefined { return this.#endpoint }

  /**
   * Ends every open prompt and forgets every terminal, without closing the
   * listener. A stopped run's prompts must fail their helpers at once, while
   * the same broker stays usable if that Session is resumed.
   */
  reset(): void {
    for (const pending of [...this.#pending.values()]) this.#settle(pending, { refusal: "disconnected" })
    this.#terminals.clear()
    this.#attachments.clear()
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#unsubscribe()
    for (const pending of [...this.#pending.values()]) this.#settle(pending, { refusal: "disconnected" })
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
    await this.#starting?.catch(() => {})
    await this.#closePipe?.()
    const server = this.#server
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true }).catch(() => {})
  }
}
