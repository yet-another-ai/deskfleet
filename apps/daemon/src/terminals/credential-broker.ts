import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { chmod, mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server, type Socket } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { buildCredentialRequest, sanitizeCredentialPrompt, type CredentialRequestMeta } from "@deskfleet/protocol/agent-credential"
import { ASKPASS_MAX_BYTES } from "./askpass.ts"

/** The subset of the Agent journal the broker needs, so tests need no native store. */
export interface CredentialJournal {
  id(): Promise<string>
  read(sessionId: string): Promise<AgentSnapshot>
  serial<T>(sessionId: string, action: () => Promise<T>): Promise<T>
  commit(snapshot: AgentSnapshot, changes: { elicitations?: AgentElicitation[]; events?: AgentEventDraft[] }): Promise<unknown>
  event(sessionId: string, kind: "elicitation", payload: AgentElicitation, context?: Partial<AgentEventDraft>): AgentEventDraft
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
}

interface Pending {
  elicitationId: string
  requestId: string
  waiters: Set<(result: { secret?: string; declined?: boolean }) => void>
}

function stableRequestId(parts: (string | undefined)[]): string {
  return createHash("sha256").update(parts.map(part => part ?? "").join("\u0000")).digest("hex").slice(0, 32)
}

/** Credential prompts from a program are durable questions, never auto-answered. */
export class CredentialBroker {
  readonly #journal: CredentialJournal
  readonly #terminals = new Map<string, CredentialTerminalContext>()
  readonly #pending = new Map<string, Pending>()
  readonly #byElicitation = new Map<string, Pending>()
  readonly #sockets = new Set<Socket>()
  readonly #token = randomBytes(32).toString("hex")
  #server: Server | undefined
  #directory: string | undefined
  #endpoint: string | undefined
  #starting: Promise<string> | undefined
  #closed = false

  constructor(journal: CredentialJournal) {
    this.#journal = journal
  }

  register(terminalId: string, context: CredentialTerminalContext): void {
    this.#terminals.set(terminalId, context)
  }

  unregister(terminalId: string): void {
    this.#terminals.delete(terminalId)
    for (const [id, pending] of this.#pending) {
      if (id.startsWith(`${terminalId}\u0000`)) this.#settle(pending, { declined: true })
    }
  }

  /**
   * Child environment that routes credential prompts here.
   *
   * `SSH_ASKPASS_REQUIRE=force` is set only because this broker can actually
   * answer: a DeskFleet client is the UI. Without the broker listening the
   * helper exits non-zero, so programs fail fast rather than hang on a TTY.
   */
  async environment(terminalId: string, helperPath: string): Promise<Record<string, string>> {
    const endpoint = await this.#listen()
    return {
      SUDO_ASKPASS: helperPath,
      SSH_ASKPASS: helperPath,
      SSH_ASKPASS_REQUIRE: "force",
      GIT_ASKPASS: helperPath,
      DESKFLEET_ASKPASS_ENDPOINT: endpoint,
      DESKFLEET_ASKPASS_TOKEN: this.#token,
      DESKFLEET_ASKPASS_TERMINAL: terminalId,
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
    const record = message as { token?: unknown; terminalId?: unknown; prompt?: unknown; program?: unknown; argv?: unknown }
    const token = typeof record.token === "string" ? Buffer.from(record.token) : undefined
    const expected = Buffer.from(this.#token)
    if (!token || token.length !== expected.length || !timingSafeEqual(token, expected)) { socket.destroy(); return }
    const terminalId = typeof record.terminalId === "string" ? record.terminalId : ""
    const context = this.#terminals.get(terminalId)
    if (!context) { this.#refuse(socket); return }
    const prompt = sanitizeCredentialPrompt(typeof record.prompt === "string" ? record.prompt : "")
    const program = programName(record.program, record.argv, prompt)
    try {
      const result = await this.#request(terminalId, context, prompt, program)
      if (result.secret === undefined) { this.#refuse(socket); return }
      // The plaintext leaves memory only over this local socket, to the helper's
      // stdout. It is never written to the PTY, the journal, or any log.
      socket.end(`${JSON.stringify({ secret: result.secret })}\n`)
    } catch {
      this.#refuse(socket)
    }
  }

  #refuse(socket: Socket): void {
    socket.end(`${JSON.stringify({ declined: true })}\n`)
  }

  async #request(terminalId: string, context: CredentialTerminalContext, prompt: string, program: string): Promise<{ secret?: string }> {
    const turnId = context.turnId()
    const requestId = stableRequestId([terminalId, program, prompt, turnId])
    const key = `${terminalId}\u0000${requestId}`
    // Repeated prompts for the same operation join the open question rather than
    // raising a second notification; a retry after a wrong answer reuses it too.
    const existing = this.#pending.get(key)
    if (existing) return this.#await(existing)
    const providerSessionId = context.providerSessionId()
    if (!providerSessionId) return {}
    const meta: CredentialRequestMeta = {
      requestId,
      terminalId,
      program,
      operation: context.operation,
      ...(turnId ? { turnId } : {}),
      ...(context.toolCallId?.() ? { toolCallId: context.toolCallId()! } : {}),
      ...(context.machineId?.() ? { machineId: context.machineId()! } : {}),
      ...(context.teamId?.() ? { teamId: context.teamId()! } : {}),
    }
    const request = buildCredentialRequest({ providerSessionId, prompt, meta })
    const elicitationId = await this.#journal.id()
    const pending: Pending = { elicitationId, requestId, waiters: new Set() }
    this.#pending.set(key, pending)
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
      this.#pending.delete(key)
      this.#byElicitation.delete(elicitationId)
      return {}
    }
    return this.#await(pending)
  }

  #await(pending: Pending): Promise<{ secret?: string }> {
    return new Promise(resolve => {
      pending.waiters.add(result => resolve(result.declined ? {} : { secret: result.secret }))
    })
  }

  /** Called with the unredacted answer; the journal only ever stores `[redacted]`. */
  answer(elicitationId: string, secret: string | undefined): boolean {
    const pending = this.#byElicitation.get(elicitationId)
    if (!pending) return false
    this.#settle(pending, secret === undefined ? { declined: true } : { secret })
    return true
  }

  #settle(pending: Pending, result: { secret?: string; declined?: boolean }): void {
    for (const [key, value] of this.#pending) if (value === pending) this.#pending.delete(key)
    this.#byElicitation.delete(pending.elicitationId)
    const waiters = [...pending.waiters]
    pending.waiters.clear()
    for (const waiter of waiters) waiter(result)
  }

  get endpoint(): string | undefined { return this.#endpoint }

  async close(): Promise<void> {
    this.#closed = true
    for (const pending of new Set(this.#byElicitation.values())) this.#settle(pending, { declined: true })
    for (const socket of this.#sockets) socket.destroy()
    this.#sockets.clear()
    const server = this.#server
    if (server?.listening) await new Promise<void>(resolve => server.close(() => resolve()))
    if (this.#directory) await rm(this.#directory, { recursive: true, force: true }).catch(() => {})
  }
}

function programName(program: unknown, argv: unknown, prompt: string): string {
  if (typeof program === "string" && program) return program
  if (Array.isArray(argv) && typeof argv[0] === "string" && argv[0]) {
    const first = argv[0]
    if (/^(sudo|ssh|git|gpg)\b/iu.test(first)) return first.toLowerCase()
  }
  // Credential prompts name their program: "[sudo] password for…", "Enter passphrase for key…".
  if (/\bsudo\b/iu.test(prompt)) return "sudo"
  if (/passphrase for key|\bssh\b/iu.test(prompt)) return "ssh"
  if (/\bgpg\b|pinentry/iu.test(prompt)) return "gpg"
  if (/\bgit\b|^(username|password) for/iu.test(prompt)) return "git"
  return "unknown"
}
