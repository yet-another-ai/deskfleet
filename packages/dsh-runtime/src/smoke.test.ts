import assert from "node:assert/strict"
import { EventEmitter, once } from "node:events"
import { createInterface } from "node:readline"
import { PassThrough } from "node:stream"
import test, { type TestContext } from "node:test"
import { PROTOCOL_VERSION } from "@agentclientprotocol/sdk/unstable"
import { checkDshAcp } from "../smoke.ts"

// Hold the child at each protocol boundary without starting Electron or waiting in real time.
function fixture(t: TestContext, translated: boolean) {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const lines = createInterface({ input: stdin })
  const requests = lines[Symbol.asyncIterator]()
  const disconnected = once(stdin, "finish")
  const signals: (NodeJS.Signals | number | undefined)[] = []
  const child = Object.assign(new EventEmitter(), {
    stdin, stdout,
    kill(signal?: NodeJS.Signals | number) {
      signals.push(signal)
      return child.emit("close", null, signal)
    },
  })
  t.after(() => { lines.close(); stdin.destroy(); stdout.destroy() })
  const check = checkDshAcp(child, process.cwd(), translated)
  const respond = async (method: string, result: object) => {
    const line = await requests.next()
    assert.ok(!line.done, `stdin closed before ${method}`)
    const request = JSON.parse(line.value)
    assert.equal(request.method, method)
    stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }) + "\n")
  }
  async function createSession() {
    await respond("initialize", { protocolVersion: PROTOCOL_VERSION, agentInfo: { name: "dsh", version: "test" }, agentCapabilities: {} })
    await respond("session/new", { sessionId: "test" })
    await disconnected
  }
  return { child, check, createSession, disconnected, signals }
}

test("Rosetta can finish a slow ACP startup and exit cleanly after DSH's own five-second grace", async t => {
  const f = fixture(t, true)
  t.mock.timers.tick(190_000)
  await f.createSession()
  t.mock.timers.tick(6_000)
  f.child.emit("close", 0, null)
  await f.check
  t.mock.timers.tick(300_000)
  assert.deepEqual(f.signals, [])
})

test("an unresponsive translated host is killed and fails the clean exit check", async t => {
  const f = fixture(t, true)
  await f.createSession()
  t.mock.timers.tick(30_000)
  assert.deepEqual(f.signals, ["SIGKILL"])
  await assert.rejects(f.check, /must exit cleanly/)
})

for (const translated of [false, true]) {
  test(`a stalled ${translated ? "Rosetta" : "native"} startup reports its original error after forced cleanup`, async t => {
    const f = fixture(t, translated)
    t.mock.timers.tick(translated ? 300_000 : 30_000)
    await f.disconnected
    t.mock.timers.tick(5_000)
    assert.deepEqual(f.signals, [])
    t.mock.timers.tick(translated ? 25_000 : 5_000)
    assert.deepEqual(f.signals, ["SIGKILL"])
    await assert.rejects(f.check, /ACP initialize timed out/)
  })
}
