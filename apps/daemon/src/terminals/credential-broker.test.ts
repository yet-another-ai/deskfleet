import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentCommand, AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { auditedElicitationResponse, hasSecretElicitationField, redactElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import { buildCredentialRequest, classifyCredentialPrompt, credentialAnswer, credentialRequestMeta, isCredentialRequest, sanitizeCredentialPrompt } from "@deskfleet/protocol/agent-credential"
import type { NativeTerminal, TerminalConfig } from "@deskfleet/native"
import { TerminalSessions } from "./terminals.ts"
import { MAX_TERMINAL_HISTORY_READ_BYTES } from "./history.ts"
import { CredentialBroker, type CredentialClients, type CredentialJournal } from "./credential-broker.ts"
import { agentCredentialContext } from "./credential-context.ts"
import { ASKPASS_EXIT, runAskpass } from "./askpass.ts"
import { askpassLauncher } from "./askpass-launcher.ts"
import { AcpTerminals } from "../acp/terminals.ts"
import { AgentElicitations } from "../agent/elicitations.ts"
import type { AgentJournal } from "../agent/store.ts"

type NativeEvent = Awaited<ReturnType<NativeTerminal["nextEvent"]>>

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
    runs: [], inputs: [], turns: [], permissions: [], elicitations: [],
  } as unknown as AgentSnapshot

  async id(): Promise<string> { return String(this.#next++) }
  async read(): Promise<AgentSnapshot> { return this.snapshot }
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
    turnId: () => "t1",
    operation: "git push origin main",
    program,
    machineId: () => "m1",
    teamId: () => "team1",
  }
}

async function broker(options: { clients?: FakeClients } = {}): Promise<{
  journal: FakeJournal; broker: CredentialBroker; clients: FakeClients
  env: Record<string, string>; close: () => Promise<void>
}> {
  const journal = new FakeJournal()
  const clients = options.clients ?? new FakeClients()
  const instance = new CredentialBroker(journal, clients)
  instance.register("term-1", session())
  const env = await instance.environment("term-1", "/does/not/matter")
  return { journal, broker: instance, clients, env, close: () => instance.close() }
}

function streams(): { streams: never; output: string[]; errors: string[] } {
  const output: string[] = []
  const errors: string[] = []
  return {
    output, errors,
    streams: {
      output: { write: (value: string) => { output.push(value); return true } },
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
    assert.equal(meta.program, "ssh")
    assert.equal(meta.kind, "secret")
    assert.equal(meta.operation, "git push origin main")
    assert.equal(meta.terminalId, "term-1")
    assert.equal(meta.turnId, "t1")
    assert.ok(meta.requestId.length > 0)

    assert.ok(instance.answer(row.id, SECRET), "the broker delivers the answer to the waiting helper")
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
test("the wired stack carries an answer from respond() to the helper without touching the PTY", async () => {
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
    generation: 0, running: true, connected: true,
  }), instance)
  try {
    await sessions.init()
    const credentials = agentCredentialContext({
      broker: instance,
      historyDirectory: sessions.directory,
      session: {
        sessionId: "s1",
        providerSessionId: () => "provider-1",
        turnId: () => undefined,
        machineId: () => "m1",
      },
    })
    const terminals = new AcpTerminals(
      { sessions, cwd: directory, credentials },
      () => {},
    )

    const created = await terminals.create({ sessionId: "provider-1", command: "ssh", args: ["git@example.com"] } as never)
    assert.ok(created.terminalId, "the terminal was created")
    const env = configs[0]?.env ?? {}
    assert.ok(env.SSH_ASKPASS, "create() must inject the askpass helper into the child environment")
    assert.equal(env.SSH_ASKPASS_REQUIRE, "force")
    assert.equal(env.DESKFLEET_ASKPASS_PROGRAM, "ssh", "the program identity comes from the spawned command")
    assert.ok(env.DESKFLEET_ASKPASS_TOKEN && env.DESKFLEET_ASKPASS_ENDPOINT)

    // The program prompts. Its helper reaches the broker over the real socket.
    const { streams: io, output } = streams()
    const running = runAskpass(["Enter passphrase for key:"], io, env)
    const row = await pendingRow(journal)
    assert.ok(row, "the helper invocation must raise a durable question")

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
      generation: 0, running: true, connected: true,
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

test("the secret is never written to the terminal transcript on disk", async () => {
  const directory = await mkdtemp(join(tmpdir(), "df-askpass-history-"))
  const { journal, broker: instance, env, close } = await broker()
  const spawned: FakeTerminal[] = []
  const sessions = new TerminalSessions({
    directory,
    factory: async () => { const terminal = new FakeTerminal(); spawned.push(terminal); return terminal as unknown as NativeTerminal },
  })
  try {
    await sessions.init()
    const summary = await sessions.run({ terminalId: "term-1", title: "git push", command: "ssh", cols: 80, rows: 24 })
    const prompt = Buffer.from("Enter passphrase for key '/home/dev/.ssh/id_ed25519': ")
    spawned[0]!.emit({ kind: "data", data: prompt } as never)
    for (let attempt = 0; attempt < 200 && sessions.snapshot(summary.id).end < prompt.length; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const { streams: io } = streams()
    const running = runAskpass([prompt.toString()], io, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    instance.answer(row.id, SECRET)
    assert.equal(await running, 0)
    await new Promise(resolve => setTimeout(resolve, 50))

    assert.deepEqual(spawned[0]!.writes, [], "the broker must not write the secret into the PTY")
    const transcript = await readAll(sessions, summary.id)
    assert.ok(transcript.includes("Enter passphrase"), "the prompt itself is still transcribed")
    assert.ok(!transcript.toString("utf8").includes(SECRET), "the transcript must not contain the secret")

    const files: string[] = []
    const walk = async (path: string): Promise<void> => {
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name)
        if (entry.isDirectory()) await walk(child)
        else files.push(child)
      }
    }
    await walk(directory)
    assert.ok(files.length > 0, "the history directory must actually contain transcript files")
    for (const file of files) {
      const contents = await readFile(file, "utf8").catch(() => "")
      assert.ok(!contents.includes(SECRET), `terminal history ${file} must not contain the secret`)
    }
  } finally {
    await close()
    await sessions.close()
    await rm(directory, { recursive: true, force: true })
  }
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
    instance.answer(row.id, undefined)
    assert.equal(await first, ASKPASS_EXIT.declined)
    assert.equal(await second, ASKPASS_EXIT.declined)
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

test("a prompt nobody can answer fails at once, while an attached client may take its time", async () => {
  const clients = new FakeClients()
  const { journal, broker: instance, env, close } = await broker({ clients })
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

    // Nobody attached at prompt time: fail immediately, and journal nothing.
    clients.set(false)
    const before = journal.rows.length
    const unattended = await exitWithin(runAskpass(["Enter passphrase:"], io, env), 3_000)
    assert.equal(unattended, ASKPASS_EXIT.unattended, "an unattended prompt must fail fast")
    assert.equal(journal.rows.length, before, "an unanswerable prompt must not raise a question")
    assert.match(errors.join(""), /nobody is attached/u)
  } finally { await close() }
})

test("a client that disconnects while a prompt is open fails the helper immediately", async () => {
  const clients = new FakeClients()
  const { journal, broker: instance, env, close } = await broker({ clients })
  try {
    const { streams: io } = streams()
    const running = runAskpass(["Enter passphrase:"], io, env)
    assert.ok(await pendingRow(journal), "the prompt is open while a client is attached")

    clients.set(false)
    assert.equal(await exitWithin(running, 3_000), ASKPASS_EXIT.disconnected,
      "losing the last client must fail the helper promptly, with its own exit code")
    assert.ok(instance.answer("1", SECRET) === false, "the abandoned question has no waiter left")
  } finally { await close() }
})

test("a stale question whose answer reaches nothing is cancelled, not recorded as resolved", async () => {
  const { journal, broker: instance, close } = await broker()
  try {
    // A question left over from a previous daemon process: journaled, but no
    // helper is waiting for it anywhere.
    assert.equal(instance.answer("stale-elicitation", SECRET), false,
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
      generation: 0, running: true, connected: true,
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
    const other = await instance.environment("term-2", "/does/not/matter")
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
    const prompt = "The authenticity of host 'example.com' can't be established. Are you sure you want to continue connecting (yes/no/[fingerprint])?"
    const running = runAskpass([prompt], io, env)
    const row = await pendingRow(journal)
    assert.ok(row)
    const meta = credentialRequestMeta(row.request)!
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
  assert.match(askpassLauncher("/usr/bin/node", ["/opt/a b/main.js", "--deskfleet-askpass"], "linux"), /^#!\/bin\/sh\nexec '\/usr\/bin\/node' '\/opt\/a b\/main\.js' '--deskfleet-askpass' "\$@"\n$/u)
  assert.match(askpassLauncher("C:\\n.exe", ["--deskfleet-askpass"], "win32"), /@echo off\r\nsetlocal DisableDelayedExpansion\r\n"C:\\n\.exe" "--deskfleet-askpass" %\*\r\n/u)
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
