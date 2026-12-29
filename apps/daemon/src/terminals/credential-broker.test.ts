import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { fileURLToPath } from "node:url"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { connect, Server } from "node:net"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"
import type { AgentCommand, AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { auditedElicitationResponse, hasSecretElicitationField, redactElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import { buildCredentialRequest, classifyCredentialPrompt, credentialAnswer, credentialRequestMeta, isCredentialRequest, sanitizeCredentialPrompt } from "@deskfleet/protocol/agent-credential"
import type { NativeTerminal, TerminalConfig } from "@deskfleet/native"
import { TerminalSessions } from "./terminals.ts"
import { MAX_TERMINAL_HISTORY_READ_BYTES } from "./history.ts"
import { CredentialBroker, type CredentialClients, type CredentialJournal } from "./credential-broker.ts"
import { agentCredentialContext } from "./credential-context.ts"
import { ASKPASS_EXIT, runAskpass, type AskpassStreams } from "./askpass.ts"
import { askpassLauncher, writeAskpassHelper } from "./askpass-launcher.ts"
import { AcpTerminals } from "../acp/terminals.ts"
import { AgentElicitations } from "../agent/elicitations.ts"
import type { AgentJournal } from "../agent/store.ts"

type NativeEvent = Awaited<ReturnType<NativeTerminal["nextEvent"]>>

const executeFile = promisify(execFile)
const SECRET = "correct-horse-battery-staple"

class FakeTerminal {
  readonly events: NativeEvent[] = []
  waiting: ((event: NativeEvent) => void) | undefined
  closed = false
  readonly writes: Buffer[] = []

  emit(event: NativeEvent): void {
    if (this.waiting) { const waiting = this.waiting; this.waiting = undefined; waiting(event) }
    else this.events.push(event)
  }
  async nextEvent(): Promise<NativeEvent> {
    if (this.events.length) return this.events.shift()!
    return new Promise(resolve => { this.waiting = resolve })
  }
  async write(data: Buffer): Promise<void> { this.writes.push(data) }
  async resize(): Promise<void> {}
  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.emit(null)
  }
}

async function readAll(sessions: TerminalSessions, id: string): Promise<Buffer> {
  const chunks: Buffer[] = []
  const end = sessions.snapshot(id).end
  for (let offset = 0; offset < end;) {
    const data = await sessions.read(id, offset, MAX_TERMINAL_HISTORY_READ_BYTES)
    chunks.push(data)
    offset += data.length
  }
  return Buffer.concat(chunks)
}

class FakeJournal implements CredentialJournal {
  readonly committed: AgentEventDraft[] = []
  readonly rows: AgentElicitation[] = []
  readonly commands: AgentCommand[] = []
  #next = 1
  snapshot: AgentSnapshot = {
    session: { id: "s1", lifecycle: "ready", archiveState: "active", title: "Deploy" },
    runs: [], inputs: [], turns: [{ id: "3", runGeneration: 7, state: "running" }], permissions: [], elicitations: [],
  } as unknown as AgentSnapshot

  async id(): Promise<string> { return String(this.#next++) }
  async runtime(): Promise<AgentSnapshot> { return this.snapshot }
  async serial<T>(_sessionId: string, action: () => Promise<T>): Promise<T> { return action() }
  async commit(_snapshot: AgentSnapshot, changes: { elicitations?: AgentElicitation[]; events?: AgentEventDraft[]; command?: AgentCommand }): Promise<unknown> {
    for (const row of changes.elicitations ?? []) {
      // Mirror the real journal: a row replaces its previous state, and the
      // snapshot the next reader sees contains it.
      const index = this.snapshot.elicitations.findIndex(entry => entry.id === row.id)
      if (index >= 0) this.snapshot.elicitations[index] = row
      else this.snapshot.elicitations.push(row)
      this.rows.push(row)
    }
    for (const event of changes.events ?? []) this.committed.push(event)
    if (changes.command) this.commands.push(changes.command)
    return {}
  }
  event(sessionId: string, kind: "elicitation", payload: AgentElicitation, context: Partial<AgentEventDraft> = {}): AgentEventDraft {
    return { sessionId, kind, payload, createdAt: new Date().toISOString(), ...context } as AgentEventDraft
  }
  /** Everything this daemon would persist or sync upstream. */
  persisted(): string {
    return JSON.stringify({ rows: this.rows, events: this.committed, commands: this.commands, snapshot: this.snapshot })
  }
}

/** A controllable stand-in for "some client is attached to this Session". */
class FakeClients implements CredentialClients {
  #attached = true
  readonly #listeners = new Set<(sessionId: string) => void>()
  attached(): boolean { return this.#attached }
  onChange(listener: (sessionId: string) => void): () => void {
    this.#listeners.add(listener)
    return () => { this.#listeners.delete(listener) }
  }
  set(value: boolean, sessionId = "s1"): void {
    this.#attached = value
    for (const listener of this.#listeners) listener(sessionId)
  }
}

function session(program = "ssh") {
  return {
    sessionId: "s1",
    providerSessionId: () => "provider-1",
    turnId: () => "3",
    operation: "git push origin main",
    program,
    machineId: () => "m1",
    teamId: () => "team1",
  }
}

async function broker(options: { clients?: FakeClients; disconnectGraceMs?: number } = {}): Promise<{
  journal: FakeJournal; broker: CredentialBroker; clients: FakeClients
  env: Record<string, string>; close: () => Promise<void>
}> {
  const journal = new FakeJournal()
  const clients = options.clients ?? new FakeClients()
  const instance = new CredentialBroker(journal, clients, options.disconnectGraceMs === undefined ? {} : { disconnectGraceMs: options.disconnectGraceMs })
  instance.register("term-1", session())
  const env = await instance.environment("term-1")
  return { journal, broker: instance, clients, env, close: () => instance.close() }
}

function streams(): { streams: AskpassStreams; output: string[]; errors: string[] } {
  const output: string[] = []
  const errors: string[] = []
  return {
    output, errors,
    streams: {
      output: { write: (value: string, done?: () => void) => { output.push(value); done?.(); return true } },
      error: { write: (value: string) => { errors.push(value); return true } },
    } as never,
  }
}

/**
 * Bounds a helper's exit so a regression that reinstates the old "wait
 * forever" behavior fails this suite instead of hanging it. The bound belongs
 * to the test only: production must never cancel a prompt on a timer.
 */
async function exitWithin(running: Promise<number>, ms: number): Promise<number | "still waiting"> {
  return Promise.race([
    running,
    new Promise<"still waiting">(resolve => setTimeout(() => resolve("still waiting"), ms).unref()),
  ])
}

async function pendingRow(journal: FakeJournal, attempts = 200): Promise<AgentElicitation | undefined> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    const row = journal.snapshot.elicitations.find(entry => entry.state === "pending")
    if (row) return row
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return undefined
}

test("a program's credential prompt becomes a pending question and the answer reaches its stdout", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const { streams: io, output, errors } = streams()
    const running = runAskpass(["Enter passphrase for key '/home/u/.ssh/id_ed25519':"], io, env)

    const row = await pendingRow(journal)
    assert.ok(row, "the prompt must produce a durable pending question")
    const meta = credentialRequestMeta(row.request)
    assert.ok(meta, "the question carries credential metadata")
    assert.equal(row.runGeneration, 7)
    assert.equal(meta.program, "ssh")
    assert.equal(meta.kind, "secret")
    assert.equal(meta.operation, "git push origin main")
    assert.equal(meta.terminalId, "term-1")
    assert.equal(meta.turnId, "3")
    assert.ok(meta.requestId.length > 0)

    assert.ok(await instance.answer(row.id, SECRET), "the broker delivers the answer to the waiting helper")
    assert.equal(await running, 0)
    assert.equal(output.join(""), `${SECRET}\n`)
    assert.deepEqual(errors, [])
  } finally { await close() }
})

/**
 * Covers the wiring end to end: the production credential context installs the
 * helper environment during `AcpTerminals.create`, a helper invocation becomes
 * a question, and `AgentElicitations.respond` delivers the answer. Reverting
 * any link in that chain -- the context on the terminal handler, the sink on
 * the elicitations, or the adapter itself -- fails this test.
 */
test("the wired stack journals a readable Windows operation and delivers the answer without touching the PTY", async () => {
  const directory = await mkdtemp(join(tmpdir(), "df-askpass-wired-"))
  const journal = new FakeJournal()
  const clients = new FakeClients()
  const instance = new CredentialBroker(journal, clients)
  const spawned: FakeTerminal[] = []
  const configs: TerminalConfig[] = []
  const sessions = new TerminalSessions({
    directory,
    factory: async config => {
      configs.push(config)
      const terminal = new FakeTerminal()
      spawned.push(terminal)
      return terminal as unknown as NativeTerminal
    },
  })
  const elicitations = new AgentElicitations(journal as unknown as AgentJournal, "s1", () => ({
    generation: 7, running: true, connected: true,
  }), instance)
  try {
    await sessions.init()
    const credentials = agentCredentialContext({
      broker: instance,
      historyDirectory: sessions.directory,
      session: {
        sessionId: "s1",
        providerSessionId: () => "provider-1",
        turnId: () => "3",
        machineId: () => "m1",
      },
    })
    const terminals = new AcpTerminals(
      { sessions, cwd: directory, credentials },
      () => {},
    )

    const created = await terminals.create({
      sessionId: "provider-1",
      command: String.raw`C:\Program Files\Git\a very long installation directory\cmd\git.exe`,
      args: ["remote", "set-url", "origin", "ssh://example.invalid/" + "x".repeat(100)],
    })
    assert.ok(created.terminalId, "the terminal was created")
    const env = configs[0]?.env ?? {}
    assert.ok(env.SSH_ASKPASS, "create() must inject the askpass helper into the child environment")
    assert.equal(env.SSH_ASKPASS_REQUIRE, "force")
    assert.equal(env.DESKFLEET_ASKPASS_PROGRAM, "git", "the program identity is the executable basename")
    assert.ok(env.DESKFLEET_ASKPASS_TOKEN && env.DESKFLEET_ASKPASS_ENDPOINT)

    // The program prompts. Its helper reaches the broker over the real socket.
    const { streams: io, output } = streams()
    const running = runAskpass(["Enter passphrase for key:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "the helper invocation must raise a durable question")
    const meta = credentialRequestMeta(row.request)
    assert.equal(meta?.program, "git")
    assert.equal(meta.operation, "git remote set-url origin …", "keep the multi-word operation and truncate only between words")

    // Answer the way a client does, through the elicitation command path.
    const command = { id: "c1", params: { elicitationId: row.id }, actor: { kind: "user", userId: "u1" } } as unknown as AgentCommand
    const result = await elicitations.respond(command, { action: "accept", content: { secret: SECRET } })
    assert.equal(result.state, "resolved", "a delivered credential answer resolves its question")

    assert.equal(await running, 0, "the helper must receive the answer")
    assert.equal(output.join(""), `${SECRET}\n`, "the secret reaches the helper's stdout")

    // Nothing was ever written into the PTY, and the transcript stays clean.
    assert.deepEqual(spawned[0]?.writes, [], "no PTY write may carry the answer")
    assert.ok(!journal.persisted().includes(SECRET), "no persisted record may contain the secret")
    const transcript = await readAll(sessions, created.terminalId)
    assert.ok(!transcript.toString("utf8").includes(SECRET), "the transcript must not contain the secret")
  } finally {
    await instance.close()
    await sessions.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("the secret never reaches the journal, the command audit, or a crackable fingerprint", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const { streams: io } = streams()
    const running = runAskpass(["[sudo] password for dev:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row)

    // Answer through the real respond() path rather than by calling the
    // redaction helper directly, so a regression there is caught here.
    const elicitations = new AgentElicitations(journal as unknown as AgentJournal, "s1", () => ({
      generation: 7, running: true, connected: true,
    }), instance)
    const command = { id: "c1", params: { elicitationId: row.id }, actor: { kind: "user", userId: "u1" } } as unknown as AgentCommand
    const result = await elicitations.respond(command, { action: "accept", content: { secret: SECRET } })
    assert.equal(await running, 0)

    assert.equal((result.response as { content: Record<string, string> }).content.secret, "[redacted]")
    assert.ok(!journal.persisted().includes(SECRET), "no persisted record may contain the secret")

    // The command audit must carry no value derived from the secret: an
    // unsalted digest of a sudo password is recoverable by dictionary attack.
    const digests: unknown[] = []
    const audit = auditedElicitationResponse(row.request, { action: "accept", content: { secret: SECRET } },
      value => { digests.push(value); return "digest" })
    assert.deepEqual(audit, { secret: true }, "a secret answer gets a constant marker, not a digest")
    assert.deepEqual(digests, [], "a secret answer must never be fed to the digest function")
    assert.ok(hasSecretElicitationField(row.request))

    // A non-secret question still gets its retry-binding fingerprint.
    const plain = { mode: "form", sessionId: "p", message: "Branch?", requestedSchema: { type: "object", properties: { name: { type: "string" } } } } as never
    assert.equal(hasSecretElicitationField(plain), false)
    assert.deepEqual(auditedElicitationResponse(plain, { action: "accept" }, () => "abc"), { fingerprint: "abc" })
  } finally { await close() }
})

test("concurrent duplicate prompts share one question, and a retry after a wrong answer raises a new one", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const { streams: io } = streams()
    const first = runAskpass(["Enter passphrase:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    const firstRequestId = credentialRequestMeta(row.request)!.requestId

    // A concurrent identical prompt joins the open question.
    const second = runAskpass(["Enter passphrase:"], io, env)
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(journal.snapshot.elicitations.filter(entry => entry.state === "pending").length, 1,
      "a concurrent duplicate must not raise a second question")

    // A wrong answer settles both helpers.
    instance.answer(row.id, "incorrect")
    assert.equal(await first, 0)
    assert.equal(await second, 0)
    journal.snapshot.elicitations = journal.snapshot.elicitations.map(entry => ({ ...entry, state: "cancelled" })) as never

    // The program retries. That is a new question with a new request ID, or
    // the client and server derivations would both suppress its notification.
    const retry = runAskpass(["Enter passphrase:"], io, env)
    const retried = await pendingRow(journal)
    assert.ok(retried, "a retry after a settled answer must raise a question")
    const retryRequestId = credentialRequestMeta(retried.request)!.requestId
    assert.notEqual(retryRequestId, firstRequestId,
      "a retry must carry a new request ID so it notifies again")
    instance.answer(retried.id, SECRET)
    assert.equal(await retry, 0)
  } finally { await close() }
})

test("an attached client may take its time, and zero grace still fails unattended prompts immediately", async () => {
  const clients = new FakeClients()
  const { journal, broker: instance, env, close } = await broker({ clients, disconnectGraceMs: 0 })
  try {
    const { streams: io, errors } = streams()

    // Attached but silent: the prompt must stay open. No timer may cancel it.
    const waiting = runAskpass(["Enter passphrase:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "an attached client gets a durable question")
    let settled = false
    void waiting.then(() => { settled = true })
    await new Promise(resolve => setTimeout(resolve, 400))
    assert.equal(settled, false, "a silent but attached client must not time the prompt out")
    instance.answer(row.id, SECRET)
    assert.equal(await waiting, 0)

    // Nobody attached with zero grace: fail immediately, and journal nothing.
    clients.set(false)
    const before = journal.rows.length
    const unattended = await exitWithin(runAskpass(["Enter passphrase:"], io, env), 3_000)
    assert.equal(unattended, ASKPASS_EXIT.unattended, "an unattended prompt with zero grace must fail fast")
    assert.equal(journal.rows.length, before, "a zero-grace unanswerable prompt must not raise a question")
    assert.match(errors.join(""), /nobody is attached/u)
  } finally { await close() }
})

test("a client that disconnects cancels the prompt only after the grace period expires", async t => {
  const clients = new FakeClients()
  const { journal, broker: instance, env, close } = await broker({ clients, disconnectGraceMs: 200 })
  try {
    const { streams: io } = streams()
    const running = runAskpass(["Enter passphrase:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "the prompt is open while a client is attached")

    let settled = false
    void running.then(() => { settled = true })
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
      clients.set(false)
      t.mock.timers.tick(199)
      await Promise.resolve()
      assert.equal(settled, false, "prompt must remain open before the grace period expires")
      assert.equal(journal.snapshot.elicitations.find(entry => entry.id === row.id)?.state, "pending")

      t.mock.timers.tick(1)
    } finally {
      t.mock.timers.reset()
    }

    assert.equal(await exitWithin(running, 3_000), ASKPASS_EXIT.disconnected,
      "losing the last client past the grace period must fail the helper with its own exit code")
    assert.equal(await instance.answer(row.id, SECRET), false, "the abandoned question has no waiter left")
    await t.waitFor(() => assert.equal(journal.snapshot.elicitations.find(entry => entry.id === row.id)?.state, "cancelled"))
  } finally { await close() }
})

test("an unattended prompt cancels with unattended exit code once its grace period expires", async t => {
  const clients = new FakeClients()
  clients.set(false)
  const { journal, broker: instance, env, close } = await broker({ clients, disconnectGraceMs: 80 })
  try {
    const { streams: io, errors } = streams()
    const running = runAskpass(["Enter passphrase:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "an unattended prompt journals a pending question while waiting in grace period")

    assert.equal(await exitWithin(running, 3_000), ASKPASS_EXIT.unattended)
    assert.match(errors.join(""), /nobody is attached/u)
    assert.equal(await instance.answer(row.id, SECRET), false)
    await t.waitFor(() => assert.equal(journal.snapshot.elicitations.find(entry => entry.id === row.id)?.state, "cancelled"))
  } finally { await close() }
})

test("when the last askpass helper exits, the broker cancels its journaled question", async t => {
  const { journal, broker: instance, env, close } = await broker()
  t.after(close)
  const helper = connect(env.DESKFLEET_ASKPASS_ENDPOINT)
  t.after(() => { helper.destroy() })
  helper.write(JSON.stringify({
    terminalId: "term-1", token: env.DESKFLEET_ASKPASS_TOKEN, prompt: "Credential?",
  }) + "\n")
  const row = await pendingRow(journal)
  assert.ok(row)
  helper.destroy()
  await t.waitFor(() => assert.equal(journal.snapshot.elicitations[0]?.state, "cancelled"))
  assert.equal(await instance.answer(row.id, SECRET), false)
  assert.deepEqual(journal.rows.map(row => row.state), ["pending", "cancelled"])
})

test("failed socket startup is cleaned up and a resumed broker retries once for concurrent terminals",
  { skip: process.platform === "win32" }, async t => {
    const journal = new FakeJournal()
    const instance = new CredentialBroker(journal, new FakeClients())
    t.after(() => instance.close())
    let failedEndpoint = ""
    const listen = t.mock.method(Server.prototype, "listen", (path: string) => {
      failedEndpoint = path
      throw new Error("fixture listen failure")
    })
    await Promise.all(["first", "second"].map(id => assert.rejects(instance.environment(id), /fixture listen failure/u)))
    assert.equal(listen.mock.callCount(), 1)
    listen.mock.restore()

    instance.reset()
    instance.register("term-1", session())
    instance.register("term-2", session())
    const [env, other] = await Promise.all([instance.environment("term-1"), instance.environment("term-2")])
    assert.equal(env.DESKFLEET_ASKPASS_ENDPOINT, other.DESKFLEET_ASKPASS_ENDPOINT)
    await assert.rejects(stat(dirname(failedEndpoint)), { code: "ENOENT" })
    const io = streams()
    const result = runAskpass(["Credential?"], io.streams, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    assert.ok(await instance.answer(row.id, SECRET))
    assert.equal(await result, 0)
    assert.equal(io.output.join(""), SECRET + "\n")
  })

test("a stale question whose answer reaches nothing is cancelled, not recorded as resolved", async () => {
  const { journal, broker: instance, close } = await broker()
  try {
    // A question left over from a previous daemon process: journaled, but no
    // helper is waiting for it anywhere.
    assert.equal(await instance.answer("stale-elicitation", SECRET), false,
      "the broker reports that nothing received the answer")

    const stale = {
      id: "stale-elicitation", sessionId: "s1", runGeneration: 0, state: "pending",
      createdAt: new Date().toISOString(),
      request: buildCredentialRequest({
        providerSessionId: "provider-1",
        prompt: "Enter passphrase:",
        meta: { requestId: "r-old", terminalId: "term-gone", program: "ssh", operation: "git push", kind: "secret" },
      }),
    } as unknown as AgentElicitation
    journal.snapshot.elicitations.push(stale)

    const elicitations = new AgentElicitations(journal as unknown as AgentJournal, "s1", () => ({
      generation: 7, running: true, connected: true,
    }), instance)
    const command = { id: "c9", params: { elicitationId: stale.id }, actor: { kind: "user", userId: "u1" } } as unknown as AgentCommand
    const result = await elicitations.respond(command, { action: "accept", content: { secret: SECRET } })

    // Recording "resolved" here would claim an answer was applied when the
    // waiting helper no longer exists to receive it.
    assert.equal(result.state, "cancelled", "an undeliverable credential answer must not resolve its question")
    assert.ok(!journal.persisted().includes(SECRET), "the undelivered secret is still never persisted")
  } finally { await close() }
})

test("a token from one terminal cannot raise prompts for another", async () => {
  const { broker: instance, env, close } = await broker()
  try {
    instance.register("term-2", session("sudo"))
    const other = await instance.environment("term-2")
    assert.notEqual(other.DESKFLEET_ASKPASS_TOKEN, env.DESKFLEET_ASKPASS_TOKEN,
      "each child gets its own token, so one cannot speak for another")
    assert.equal(other.DESKFLEET_ASKPASS_PROGRAM, "sudo")

    const { streams: io } = streams()
    const code = await runAskpass(["Enter passphrase:"], io,
      { ...env, DESKFLEET_ASKPASS_TERMINAL: "term-2" })
    assert.notEqual(code, 0, "term-1's token must not authorize a prompt for term-2")
  } finally { await close() }
})

test("an unregistered terminal is refused rather than answered", async () => {
  const { broker: instance, env, close } = await broker()
  try {
    const { streams: io } = streams()
    const code = await runAskpass(["Enter passphrase:"], io, { ...env, DESKFLEET_ASKPASS_TERMINAL: "unknown-terminal" })
    assert.notEqual(code, 0)
  } finally { await close() }
})

test("without a broker in the environment the helper fails fast instead of hanging", async () => {
  const { streams: io, errors } = streams()
  const code = await runAskpass(["Enter passphrase:"], io, {})
  assert.equal(code, ASKPASS_EXIT.unattended, "a missing broker must fail fast, not block on a TTY")
  assert.match(errors.join(""), /no credential broker is attached/u)
})

test("a host-key confirmation is presented as a visible choice, never as a secret", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const { streams: io } = streams()
    const prompt = "x".repeat(210) + "The authenticity of host 'example.com' can't be established. Are you sure you want to continue connecting (yes/no/[fingerprint])?"
    const running = runAskpass([prompt], io, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    const meta = credentialRequestMeta(row.request)!
    assert.ok(row.request.message.includes("yes/no"))
    assert.equal(meta.kind, "confirmation", "a yes/no question is not a credential")
    assert.equal(hasSecretElicitationField(row.request), false,
      "a confirmation must not be rendered or stored as a secret")

    // Its answer is journaled as itself, so the audit shows what was approved.
    const redacted = redactElicitationResponse(row.request, { action: "accept", content: { confirm: "yes" } } as never)
    assert.equal((redacted as { content: Record<string, string> }).content.confirm, "yes")
    assert.equal(credentialAnswer({ action: "accept", content: { confirm: "yes" } }), "yes")

    instance.answer(row.id, "yes")
    assert.equal(await running, 0)
  } finally { await close() }
})

test("prompt classification, sanitation, and launcher quoting", () => {
  assert.equal(classifyCredentialPrompt("Enter passphrase for key '/x/id_ed25519':"), "secret")
  assert.equal(classifyCredentialPrompt("[sudo] password for dev:"), "secret")
  assert.equal(classifyCredentialPrompt("Are you sure you want to continue connecting (yes/no)?"), "confirmation")
  assert.equal(sanitizeCredentialPrompt("Enter\u0007 passphrase\r\n  for key"), "Enter passphrase for key")
  assert.equal(sanitizeCredentialPrompt("x".repeat(260)).length, 201)
  assert.match(askpassLauncher("/usr/bin/node", ["/opt/a b/main.js", "--deskfleet-askpass"]), /^#!\/bin\/sh\nexec '\/usr\/bin\/node' '\/opt\/a b\/main\.js' '--deskfleet-askpass' "\$@"\n$/u)
})

test("credential metadata is only recognized on well-formed requests", () => {
  assert.equal(isCredentialRequest({ message: "hi" }), false)
  assert.equal(isCredentialRequest({ _meta: { deskfleet: { credentialRequest: { requestId: "" } } } }), false)
  assert.equal(isCredentialRequest(undefined), false)
  assert.equal(credentialAnswer({ action: "decline" }), undefined)
  // `kind` is additive: a question journaled before it existed reads as secret.
  const legacy = { _meta: { deskfleet: { credentialRequest: { requestId: "r", terminalId: "t", program: "ssh", operation: "op" } } } }
  assert.equal(credentialRequestMeta(legacy)!.kind, "secret")
})

test("missing turn and zero generation refuse without a journal transaction", async () => {
  const { journal, env, close } = await broker()
  try {
    journal.snapshot.turns[0]!.runGeneration = 0
    for (const turns of [journal.snapshot.turns, []]) {
      journal.snapshot.turns = turns
      const { streams: io, errors } = streams()
      assert.equal(await exitWithin(runAskpass(["prompt"], io, env), 3000), ASKPASS_EXIT["no-turn"])
      assert.match(errors.join(""), /no live agent turn/u)
      assert.deepEqual(journal.rows, [])
    }
  } finally { await close() }
})

test("the generated helpers preserve inherited and explicit helpers and fall back once", async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-chain-"))
  const journal = new FakeJournal()
  const instance = new CredentialBroker(journal, new FakeClients())
  const credentials = agentCredentialContext({ broker: instance, historyDirectory: directory, session: session() })
  const before = { ...process.env }
  const script = join(directory, "prompt with spaces.cjs")
  const makeEnv = async (original?: string, explicit?: string): Promise<NodeJS.ProcessEnv> => ({
    ...process.env,
    ...await credentials.attach("term-1", {
      operation: "test", program: "git",
      inherited: { GIT_ASKPASS: original }, supplied: explicit === undefined ? {} : { GIT_ASKPASS: explicit },
    }),
  })
  try {
    await writeFile(script, 'if (Object.keys(process.env).some(k => k.startsWith("DESKFLEET_ASKPASS_"))) process.exit(1); console.log("fixture-response")')
    const env = await makeEnv(process.execPath, "unused-second-choice")
    // A broken chain would create an unanswered form. Bound the test child so that regression fails.
    const first = await executeFile(env.GIT_ASKPASS!, [script], { env, timeout: 12000 })
    assert.equal(first.stdout, "fixture-response\n")
    assert.deepEqual(journal.rows, [])
    const direct = await makeEnv(undefined, process.execPath)
    assert.equal(direct.GIT_ASKPASS, process.execPath)

    for (const reason of ["declined", "empty", "missing", "recursive", "timed out", "absent"]) {
      await t.test(reason, async () => {
        const original = reason === "recursive" ? env.GIT_ASKPASS : reason === "missing" ? join(directory, "missing.exe")
          : reason === "absent" ? undefined : process.execPath
        await writeFile(script, reason === "timed out" ? "setInterval(() => {}, 5000)" : reason === "empty" ? "" : "process.exit(1)")
        const childEnv = await makeEnv(original)
        const beforeRows = journal.rows.length
        const running = executeFile(childEnv.GIT_ASKPASS!, [script], { env: childEnv, timeout: 12000 })
        // Attach a handler immediately so an early launcher failure is reported as an assertion.
        void running.catch(() => {})
        const deadline = Date.now() + 10000
        while (journal.rows.length === beforeRows && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
        assert.equal(journal.rows.length, beforeRows + 1)
        assert.ok(await instance.answer(journal.rows.at(-1)!.id, SECRET))
        const result = await running
        assert.equal(result.stdout, SECRET + "\n")
        assert.equal(result.stderr.trim(), reason === "absent" ? "" : `deskfleet: original helper ${reason}`)
      })
    }
    assert.deepEqual({ ...process.env }, before)
    const sibling = await executeFile(process.execPath, ["-p", 'JSON.stringify(process.env.GIT_ASKPASS ?? null)'])
    assert.equal(JSON.parse(sibling.stdout), before.GIT_ASKPASS ?? null)
  } finally {
    credentials.detach("term-1")
    await instance.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("a console-free caller can use askpass pipes without opening a console window", { skip: process.platform !== "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "df-console-free-"))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const helper = await writeAskpassHelper(directory, "GIT_ASKPASS")
  const probe = fileURLToPath(new URL("./fixtures/console-free-askpass.ps1", import.meta.url))
  const result = await executeFile("pwsh", ["-NoProfile", "-NonInteractive", "-File", probe, helper, process.execPath])
  const observation = JSON.parse(result.stdout)
  t.diagnostic(result.stdout.trim())
  assert.deepEqual(observation, { launcherConsole: false, hostWindow: false, stdout: "answer", stderr: "diagnostic", exit: 0 })
})

test("Windows broker pipe grants access exclusively to the current SID", { skip: process.platform !== "win32" }, async t => {
  const { env, close } = await broker()
  try {
    const script = `
      $ErrorActionPreference = 'Stop'
      $name = [IO.Path]::GetFileName($env:DESKFLEET_ASKPASS_ENDPOINT)
      $pipe = [IO.Pipes.NamedPipeClientStream]::new('.', $name, [IO.Pipes.PipeDirection]::InOut)
      try {
        $pipe.Connect(3000)
        $acl = $pipe.GetAccessControl()
        $acl.Sddl
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $rules = @($acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]))
        if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or
            $rules[0].IdentityReference.Value -ne $sid -or $rules[0].AccessControlType -ne 'Allow') { exit 1 }
      } finally { $pipe.Dispose() }
    `
    const result = await executeFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script],
      { env: { ...process.env, ...env } })
    t.diagnostic(result.stdout.trim())
    assert.match(result.stdout, /D:P/u)
  } finally { await close() }
})

test("a helper whose stdout rejects the answer cannot resolve the question", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const { streams: io } = streams()
    const running = runAskpass(["prompt"], { ...io,
      output: { write(_value: string, done: (err: Error) => void) { done(new Error("closed")) } } as never,
    }, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    const elicitations = new AgentElicitations(journal as unknown as AgentJournal, "s1",
      () => ({ generation: 7, running: true, connected: true }), instance)
    const command = { id: "c2", params: { elicitationId: row.id } } as unknown as AgentCommand
    const result = await elicitations.respond(command, { action: "accept", content: { secret: SECRET } })
    assert.equal(result.state, "cancelled")
    assert.equal(await running, ASKPASS_EXIT.refused)
  } finally { await close() }
})

test("an explicit decline reaches the helper with its own exit code", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const io = streams()
    const running = runAskpass(["prompt"], io.streams, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    assert.ok(await instance.answer(row.id, undefined))
    assert.equal(await running, ASKPASS_EXIT.declined)
    assert.deepEqual(io.output, [])
    assert.match(io.errors.join(""), /declined/u)
  } finally { await close() }
})

test("ACP launch preserves the daemon's inherited helper when params.env also supplies one", async () => {
  const directory = await mkdtemp(join(tmpdir(), "df-chain-env-"))
  const journal = new FakeJournal()
  const instance = new CredentialBroker(journal, new FakeClients())
  const configs: TerminalConfig[] = []
  const sessions = new TerminalSessions({ directory, factory: async config => {
    configs.push(config)
    return new FakeTerminal() as unknown as NativeTerminal
  } })
  const credentials = agentCredentialContext({ broker: instance, historyDirectory: directory, session: session() })
  const controller = new AcpTerminals({ cwd: directory, sessions, credentials }, () => {})
  const previous = process.env.GIT_ASKPASS
  try {
    process.env.GIT_ASKPASS = process.execPath
    const before = { ...process.env }
    await sessions.init()
    await controller.create({ sessionId: "provider-1", command: "git", env: [{ name: "GIT_ASKPASS", value: "agent-choice" }] })
    const env = configs[0]!.env!
    assert.equal(env.DESKFLEET_ASKPASS_ORIGINAL_GIT_ASKPASS, process.execPath)
    assert.equal(env.DESKFLEET_ASKPASS_PARAMS_GIT_ASKPASS, "agent-choice")
    assert.notEqual(env.GIT_ASKPASS, "agent-choice")
    await controller.close()
    assert.deepEqual({ ...process.env }, before)
    const sibling = await executeFile(process.execPath, ["-p", "process.env.GIT_ASKPASS"])
    assert.equal(sibling.stdout.trim(), process.execPath)
  } finally {
    if (previous === undefined) delete process.env.GIT_ASKPASS
    else process.env.GIT_ASKPASS = previous
    await instance.close()
    await sessions.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("an original helper that cannot launch falls back to one DeskFleet question", async () => {
  const { journal, broker: instance, env, close } = await broker()
  const directory = await mkdtemp(join(tmpdir(), "df-helper-launch-"))
  try {
    const original = process.platform === "win32" ? join(directory, "batch-only.cmd") : process.execPath
    if (process.platform === "win32") await writeFile(original, "@exit /b 1\r\n")
    const childEnv = { ...process.env, ...env, GIT_ASKPASS: join(directory, "wrapper"),
      DESKFLEET_ASKPASS_ORIGINAL_GIT_ASKPASS: original,
      // Exceed the POSIX exec environment limit to exercise a synchronous spawn error.
      ...(process.platform !== "win32" ? { FIXTURE_PAYLOAD: "x".repeat(3 * 1024 * 1024) } : {}),
    }
    const io = streams()
    const running = runAskpass(["GIT_ASKPASS", "prompt"], io.streams, childEnv)
    const row = await pendingRow(journal)
    assert.ok(row)
    assert.equal(journal.rows.length, 1)
    assert.ok(await instance.answer(row.id, SECRET))
    assert.equal(await running, 0)
    assert.deepEqual(io.output, [SECRET + "\n"])
    assert.match(io.errors.join(""), /original helper unavailable/u)
  } finally {
    await close()
    await rm(directory, { recursive: true, force: true })
  }
})

test("prompt survives brief disconnect within grace period and stays open after re-attach", async t => {
  const clients = new FakeClients()
  const { journal, broker: instance, env, close } = await broker({ clients, disconnectGraceMs: 250 })
  try {
    const { streams: io, output } = streams()
    const running = runAskpass(["Enter passphrase:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "the prompt is open while a client is attached")

    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
      clients.set(false)
      t.mock.timers.tick(100)
      clients.set(true)
      // Advance well past the original grace window to confirm re-attaching cleared the timer.
      t.mock.timers.tick(500)
    } finally {
      t.mock.timers.reset()
    }

    assert.equal(await instance.answer(row.id, SECRET), true, "prompt must still be answerable after brief reconnect")
    assert.equal(await exitWithin(running, 3_000), 0)
    assert.equal(output.join(""), `${SECRET}\n`)
  } finally { await close() }
})

test("unattended prompt waits within grace period for a client to attach and respond", async t => {
  const clients = new FakeClients()
  clients.set(false)
  const { journal, broker: instance, env, close } = await broker({ clients })
  try {
    const { streams: io, output } = streams()
    const running = runAskpass(["Enter passphrase:"], io, env)

    const row = await pendingRow(journal)
    assert.ok(row, "an unattended prompt should journal a pending question within the grace period")

    // Re-attaching clears the unattended grace timer; disconnecting and re-attaching afterwards stays open.
    t.mock.timers.enable({ apis: ["setTimeout"] })
    try {
      clients.set(true)
      t.mock.timers.tick(120_000)
    } finally {
      t.mock.timers.reset()
    }
    assert.equal(await instance.answer(row.id, SECRET), true, "a newly attached client should be able to answer")
    assert.equal(await exitWithin(running, 3_000), 0)
    assert.equal(output.join(""), `${SECRET}\n`)
  } finally { await close() }
})
