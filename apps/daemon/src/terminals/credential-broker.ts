import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { basename, join } from "node:path"
import type { AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { buildCredentialRequest, classifyCredentialPrompt, sanitizeCredentialPrompt, type CredentialRequestMeta } from "@deskfleet/protocol/agent-credential"
import { ASKPASS_MAX_BYTES, type AskpassRefusal } from "./askpass.ts"

/** The subset of the Agent journal the broker needs, so tests need no native store. */
export interface CredentialJournal {
  id(): Promise<string>
  read(sessionId: string): Promise<AgentSnapshot>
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
  requestId: string
  /** Groups concurrent duplicate prompts; survives settle so attempts advance. */
  identity: string
  attempt: number
  sessionId: string
  waiters: Set<(result: CredentialResult) => void>
  /** Set once decided, so a waiter attaching afterwards never blocks. */
  settled?: CredentialResult
}

interface Attachment {
  token: string
  program: string
}

function stableIdentity(parts: (string | undefined)[]): string {
  return createHash("sha256").update(parts.map(part => part ?? "").join("\u0000")).digest("hex").slice(0, 32)
}

/** A display name for the program that prompted, from the spawned command. */
export function credentialProgramName(command: string | undefined): string {
  const first = (command ?? "").trim().split(/\s+/u)[0] ?? ""
  const name = basename(first).replace(/\.(?:exe|cmd|bat)$/iu, "")
  return name || "unknown"
}

/** Credential prompts from a program are durable questions, never auto-answered. */
export class CredentialBroker {
  readonly #journal: CredentialJournal
  readonly #clients: CredentialClients
  readonly #terminals = new Map<string, CredentialTerminalContext>()
  readonly #attachments = new Map<string, Attachment>()
  readonly #pending = new Map<string, Pending>()
  readonly #byElicitation = new Map<string, Pending>()
  readonly #attempts = new Map<string, number>()
  readonly #sockets = new Set<Socket>()
  readonly #unsubscribe: () => void
  #server: Server | undefined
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
    for (const pending of new Set(this.#pending.values())) {
      if (pending.identity.startsWith(`${terminalId}\u0000`)) this.#settle(pending, { refusal: "refused" })
    }
    for (const key of [...this.#attempts.keys()]) {
      if (key.startsWith(`${terminalId}\u0000`)) this.#attempts.delete(key)
    }
  }

  #clientsChanged(sessionId: string): void {
    if (this.#clients.attached(sessionId)) return
    for (const pending of new Set(this.#pending.values())) {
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
  async environment(terminalId: string, helperPath: string): Promise<Record<string, string>> {
    const endpoint = await this.#listen()
    const program = credentialProgramName(this.#terminals.get(terminalId)?.program)
    const token = randomBytes(32).toString("hex")
    this.#attachments.set(terminalId, { token, program })
    return {
      SUDO_ASKPASS: helperPath,
      SSH_ASKPASS: helperPath,
      SSH_ASKPASS_REQUIRE: "force",
      GIT_ASKPASS: helperPath,
      DESKFLEET_ASKPASS_ENDPOINT: endpoint,
      DESKFLEET_ASKPASS_TOKEN: token,
      DESKFLEET_ASKPASS_TERMINAL: terminalId,
      DESKFLEET_ASKPASS_PROGRAM: program,
    }
  }

  #listen(): Promise<string> {
    return this.#starting ??= (async () => {
      if (this.#closed) throw new Error("Credential broker is closed")
      const directory = await mkdtemp(join(tmpdir(), "df-askpass-"))
      this.#directory = directory
      const endpoint = process.platform === "win32" ? `\\\\.\\pipe\\deskfleet-askpass-${randomUUID()}` : join(directory, "a.sock")
      const server = createServer(socket => this.#accept(socket))
      this.#server = server
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject)
        server.listen(endpoint, () => resolve())
      })
      if (process.platform !== "win32") await chmod(endpoint, 0o600)
      this.#endpoint = endpoint
      return endpoint
    })()
  }

  #accept(socket: Socket): void {
    if (this.#closed) { socket.destroy(); return }
    this.#sockets.add(socket)
    socket.on("error", () => {})
    socket.on("close", () => this.#sockets.delete(socket))
    let buffer = ""
    socket.on("data", chunk => {
      buffer += chunk.toString("utf8")
      if (buffer.length > ASKPASS_MAX_BYTES) { socket.destroy(); return }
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
    if (!token || !attachment || !expected || token.length !== expected.length || !timingSafeEqual(token, expected)) { socket.destroy(); return }
    if (!context) { this.#refuse(socket, "refused"); return }
    const prompt = sanitizeCredentialPrompt(typeof record.prompt === "string" ? record.prompt : "")
    try {
      const result = await this.#request(terminalId, context, prompt, attachment.program)
      if (result.secret === undefined) { this.#refuse(socket, result.refusal ?? "declined"); return }
      // The plaintext leaves memory only over this local socket, to the helper's
      // stdout. It is never written to the PTY, the journal, or any log.
      socket.end(`${JSON.stringify({ secret: result.secret })}\n`)
    } catch {
      this.#refuse(socket, "refused")
    }
  }

  #refuse(socket: Socket, reason: AskpassRefusal): void {
    socket.end(`${JSON.stringify({ declined: true, reason })}\n`)
  }

  async #request(terminalId: string, context: CredentialTerminalContext, prompt: string, program: string): Promise<CredentialResult> {
    const turnId = context.turnId()
    const identity = `${terminalId}\u0000${stableIdentity([program, prompt, turnId])}`
    // Concurrent duplicate prompts join the open question, so one operation
    // raises one notification. The attempt counter advances once that question
    // settles, so a retry after a wrong answer is a genuinely new question.
    const existing = this.#pending.get(identity)
    if (existing) return this.#await(existing)
    // Refuse before journaling when nobody could answer: a prompt that cannot
    // reach a human must fail the program, not hold its PTY open.
    if (!this.#clients.attached(context.sessionId)) return { refusal: "unattended" }
    const providerSessionId = context.providerSessionId()
    if (!providerSessionId) return { refusal: "refused" }
    const attempt = this.#attempts.get(identity) ?? 0
    const requestId = `${stableIdentity([identity])}:${attempt}`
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
    const elicitationId = await this.#journal.id()
    const pending: Pending = { elicitationId, requestId, identity, attempt, sessionId: context.sessionId, waiters: new Set() }
    this.#pending.set(identity, pending)
    this.#byElicitation.set(elicitationId, pending)
    const saved = await this.#journal.serial(context.sessionId, async () => {
      const snapshot = await this.#journal.read(context.sessionId)
      if (snapshot.session.lifecycle !== "ready" || snapshot.session.archiveState !== "active") return false
      const row: AgentElicitation = {
        id: elicitationId, sessionId: context.sessionId, runGeneration: 0,
        ...(turnId ? { turnId } : {}),
        request, state: "pending", createdAt: new Date().toISOString(),
      } as AgentElicitation
      await this.#journal.commit(snapshot, {
        elicitations: [row],
        events: [this.#journal.event(context.sessionId, "elicitation", row, turnId ? { turnId } : {})],
      })
      return true
    }).catch(() => false)
    if (!saved) {
      this.#pending.delete(identity)
      this.#byElicitation.delete(elicitationId)
      return { refusal: "refused" }
    }
    // A client may have gone away while the question was being journaled.
    if (!this.#clients.attached(context.sessionId)) this.#settle(pending, { refusal: "disconnected" })
    return this.#await(pending)
  }

  #await(pending: Pending): Promise<CredentialResult> {
    const settled = pending.settled
    if (settled) return Promise.resolve(settled)
    return new Promise(resolve => {
      if (pending.settled) { resolve(pending.settled); return }
      pending.waiters.add(resolve)
    })
  }

  /**
   * Called with the unredacted answer; the journal only ever stores `[redacted]`.
   *
   * Returns whether a waiting helper actually received it. A caller that
   * journals the question as resolved must check this: a question left over
   * from a previous daemon process has no waiter, and claiming it was answered
   * would record an answer that reached nothing.
   */
  answer(elicitationId: string, secret: string | undefined): boolean {
    const pending = this.#byElicitation.get(elicitationId)
    if (!pending) return false
    const delivered = pending.waiters.size > 0
    this.#settle(pending, secret === undefined ? { refusal: "declined" } : { secret })
    return delivered
  }

  #settle(pending: Pending, result: CredentialResult): void {
    if (pending.settled) return
    pending.settled = result
    for (const [key, value] of this.#pending) if (value === pending) this.#pending.delete(key)
    this.#byElicitation.delete(pending.elicitationId)
    // The next prompt for this operation is a new question, so it notifies.
    this.#attempts.set(pending.identity, pending.attempt + 1)
    const waiters = [...pending.waiters]
    pending.waiters.clear()
    for (const waiter of waiters) waiter(result)
  }

  get endpoint(): string | undefined { return this.#endpoint }

  /**
   * Ends every open prompt and forgets every terminal, without closing the
   * listener. A stopped run's prompts must fail their helpers at once, while
   * the same broker stays usable if that Session is resumed.
   */
  reset(): void {
    for (const pending of new Set(this.#byElicitation.values())) this.#settle(pending, { refusal: "disconnected" })
    this.#terminals.clear()
    this.#attachments.clear()
    this.#attempts.clear()
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
  }

  async close(): Promise<void> {
    this.#closed = true
    this.#unsubscribe()
    for (const pending of new Set(this.#byElicitation.values())) this.#settle(pending, { refusal: "disconnected" })
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
    const server = this.#server
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true }).catch(() => {})
  }
}
