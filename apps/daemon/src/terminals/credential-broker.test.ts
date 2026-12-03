import assert from "node:assert/strict"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { AgentElicitation, AgentEventDraft, AgentSnapshot } from "@deskfleet/protocol/agent"
import { credentialAnswer, credentialRequestMeta, isCredentialRequest, sanitizeCredentialPrompt } from "@deskfleet/protocol/agent-credential"
import { redactElicitationResponse } from "@deskfleet/protocol/agent-elicitation"
import type { NativeTerminal } from "@deskfleet/native"
import { TerminalSessions } from "./terminals.ts"
import { MAX_TERMINAL_HISTORY_READ_BYTES } from "./history.ts"
import { CredentialBroker, type CredentialJournal } from "./credential-broker.ts"
import { runAskpass } from "./askpass.ts"
import { askpassLauncher } from "./askpass-launcher.ts"

type NativeEvent = Awaited<ReturnType<NativeTerminal["nextEvent"]>>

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

const SECRET = "correct-horse-battery-staple"

class FakeJournal implements CredentialJournal {
  readonly committed: AgentEventDraft[] = []
  readonly rows: AgentElicitation[] = []
  #next = 1
  snapshot: AgentSnapshot = {
    session: { id: "s1", lifecycle: "ready", archiveState: "active", title: "Deploy" },
    runs: [], inputs: [], turns: [], permissions: [], elicitations: [],
  } as unknown as AgentSnapshot

  async id(): Promise<string> { return String(this.#next++) }
  async read(): Promise<AgentSnapshot> { return this.snapshot }
  async serial<T>(_sessionId: string, action: () => Promise<T>): Promise<T> { return action() }
  async commit(_snapshot: AgentSnapshot, changes: { elicitations?: AgentElicitation[]; events?: AgentEventDraft[] }): Promise<unknown> {
    for (const row of changes.elicitations ?? []) this.rows.push(row)
    for (const event of changes.events ?? []) this.committed.push(event)
    return {}
  }
  event(sessionId: string, kind: "elicitation", payload: AgentElicitation, context: Partial<AgentEventDraft> = {}): AgentEventDraft {
    return { sessionId, kind, payload, createdAt: new Date().toISOString(), ...context } as AgentEventDraft
  }
}

function context(journal: FakeJournal) {
  return {
    sessionId: "s1",
    providerSessionId: () => "provider-1",
    turnId: () => "t1",
    operation: "git push origin main",
    machineId: () => "m1",
    teamId: () => "team1",
  }
}

async function broker(): Promise<{ journal: FakeJournal; broker: CredentialBroker; env: Record<string, string>; close: () => Promise<void> }> {
  const journal = new FakeJournal()
  const instance = new CredentialBroker(journal)
  instance.register("term-1", context(journal))
  const env = await instance.environment("term-1", "/does/not/matter")
  return { journal, broker: instance, env, close: () => instance.close() }
}

test("a program's credential prompt becomes a pending question and the answer reaches its stdout", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const output: string[] = []
    const errors: string[] = []
    const streams = {
      output: { write: (value: string) => { output.push(value); return true } },
      error: { write: (value: string) => { errors.push(value); return true } },
    } as never

    const running = runAskpass(["Enter passphrase for key '/home/u/.ssh/id_ed25519':"], streams, {
      ...env, DESKFLEET_ASKPASS_PROGRAM: "ssh",
    })

    // The question is journaled before anyone answers.
    let row: AgentElicitation | undefined
    for (let attempt = 0; attempt < 200 && !row; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      row = journal.rows.find(entry => entry.state === "pending")
    }
    assert.ok(row, "the prompt must produce a durable pending question")
    const meta = credentialRequestMeta(row.request)
    assert.ok(meta, "the question carries credential metadata")
    assert.equal(meta.program, "ssh")
    assert.equal(meta.operation, "git push origin main")
    assert.equal(meta.terminalId, "term-1")
    assert.equal(meta.turnId, "t1")
    assert.equal(meta.machineId, "m1")
    assert.equal(meta.teamId, "team1")
    assert.ok(meta.requestId.length > 0)

    assert.ok(instance.answer(row.id, SECRET), "the broker delivers the answer to the waiting helper")
    const code = await running
    assert.equal(code, 0)
    assert.equal(output.join(""), `${SECRET}\n`)
    assert.deepEqual(errors, [])
  } finally { await close() }
})

test("the secret never appears in the journaled question, event, or redacted response", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const streams = { output: { write: () => true }, error: { write: () => true } } as never
    const running = runAskpass(["[sudo] password for dev:"], streams, { ...env, DESKFLEET_ASKPASS_PROGRAM: "sudo" })
    let row: AgentElicitation | undefined
    for (let attempt = 0; attempt < 200 && !row; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      row = journal.rows.find(entry => entry.state === "pending")
    }
    assert.ok(row)
    instance.answer(row.id, SECRET)
    await running

    // Everything the daemon persists or syncs upstream.
    const serialized = JSON.stringify({ rows: journal.rows, events: journal.committed })
    assert.ok(!serialized.includes(SECRET), "no persisted record may contain the secret")

    // The answer a client sends back is redacted by the existing elicitation path.
    const redacted = redactElicitationResponse(row.request, { action: "accept", content: { secret: SECRET } } as never)
    assert.ok(!JSON.stringify(redacted).includes(SECRET), "the stored response must be redacted")
    assert.equal((redacted as { content: Record<string, string> }).content.secret, "[redacted]")
    // The live value is still readable for in-process delivery only.
    assert.equal(credentialAnswer({ action: "accept", content: { secret: SECRET } }), SECRET)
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
    // A real PTY with a real transcript: the program echoes its prompt, as sudo/ssh do.
    const summary = await sessions.run({ terminalId: "term-1", title: "git push", command: "ssh", cols: 80, rows: 24 })
    const prompt = Buffer.from("Enter passphrase for key '/home/dev/.ssh/id_ed25519': ")
    spawned[0]!.emit({ kind: "data", data: prompt } as never)
    for (let attempt = 0; attempt < 200 && sessions.snapshot(summary.id).end < prompt.length; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }

    const streams = { output: { write: () => true }, error: { write: () => true } } as never
    const running = runAskpass([prompt.toString()], streams, { ...env, DESKFLEET_ASKPASS_PROGRAM: "ssh" })
    let row: AgentElicitation | undefined
    for (let attempt = 0; attempt < 200 && !row; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      row = journal.rows.find(entry => entry.state === "pending")
    }
    assert.ok(row)
    instance.answer(row.id, SECRET)
    assert.equal(await running, 0)
    // Let any stray append land before asserting.
    await new Promise(resolve => setTimeout(resolve, 50))

    // The answer travelled over the broker socket, never through terminals.input().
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

test("repeated prompts for the same operation share one question, and a declined answer fails the helper fast", async () => {
  const { journal, broker: instance, env, close } = await broker()
  try {
    const streams = { output: { write: () => true }, error: { write: () => true } } as never
    const first = runAskpass(["Enter passphrase:"], streams, { ...env, DESKFLEET_ASKPASS_PROGRAM: "ssh" })
    let row: AgentElicitation | undefined
    for (let attempt = 0; attempt < 200 && !row; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10))
      row = journal.rows.find(entry => entry.state === "pending")
    }
    assert.ok(row)
    // A second identical prompt (the program retrying) must not add a question.
    const second = runAskpass(["Enter passphrase:"], streams, { ...env, DESKFLEET_ASKPASS_PROGRAM: "ssh" })
    await new Promise(resolve => setTimeout(resolve, 150))
    assert.equal(journal.rows.filter(entry => entry.state === "pending").length, 1, "a retry must not raise a second question")

    instance.answer(row.id, undefined)
    assert.equal(await first, 1)
    assert.equal(await second, 1)
  } finally { await close() }
})

test("without a broker attached the helper fails fast instead of hanging", async () => {
  const errors: string[] = []
  const streams = {
    output: { write: () => true },
    error: { write: (value: string) => { errors.push(value); return true } },
  } as never
  const code = await runAskpass(["Enter passphrase:"], streams, {})
  assert.equal(code, 2, "a missing broker must fail fast, not block on a TTY")
  assert.match(errors.join(""), /no credential broker is attached/u)
})

test("an unregistered terminal is refused rather than answered", async () => {
  const { broker: instance, env, close } = await broker()
  try {
    const streams = { output: { write: () => true }, error: { write: () => true } } as never
    const code = await runAskpass(["Enter passphrase:"], streams, { ...env, DESKFLEET_ASKPASS_TERMINAL: "unknown-terminal" })
    assert.equal(code, 1)
  } finally { await close() }
})

test("prompt text is sanitized and the launcher quotes its interpreter path", () => {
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
})
