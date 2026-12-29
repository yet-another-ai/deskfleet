import assert from "node:assert/strict"
import test from "node:test"
import { setImmediate as flush } from "node:timers/promises"
import type { NativePeer } from "@deskfleet/native"
import { MuxConnection } from "@deskfleet/client/mux/connection"
import { MUX_LABELS, muxLane } from "@deskfleet/protocol/mux"
import { AuthorizedMux } from "../peers/authorized-mux.ts"
import { DesktopPermissions } from "./permissions.ts"
import { DesktopPreviews } from "./preview.ts"

function capture() {
  let resolve!: (frame: Buffer | null) => void
  let reject!: (error: Error) => void
  let stops = 0
  return {
    nextFrame: () => new Promise<Buffer | null>((done, fail) => { resolve = done; reject = fail }),
    stop: async () => { stops++; resolve(null) },
    stops: () => stops,
    fail: (error: Error) => reject(error),
    frame: async (jpeg: Buffer) => { resolve(jpeg); await flush() },
  }
}

/** Pair the real Mux endpoints without requiring a graphical desktop. */
function connect(previews: DesktopPreviews) {
  const client = new MuxConnection({
    role: "client", failed: assert.fail,
    async send(lane, bytes) { server.receive({ kind: "data", label: MUX_LABELS[lane], data: Buffer.from(bytes) }) },
  })
  const server = new AuthorizedMux({
    peer: {
      async sendData(label: string, data: Buffer) {
        const lane = muxLane(label)
        assert.ok(lane === "control" || lane === "bulk")
        client.receive(lane, data)
      },
    } as unknown as NativePeer,
    authorize: () => {}, failed: assert.fail,
    create: stream => stream.purpose === "preview" ? previews.open(stream) : { receive() {}, close() {} },
  })
  for (const label of Object.values(MUX_LABELS)) server.receive({ kind: "dataChannelOpen", label })
  const subscribe = async (displayId: number) => {
    const stream = client.open("preview")
    const frames: Buffer[] = []
    stream.onData = data => { assert.ok(data instanceof Uint8Array); frames.push(Buffer.from(data)) }
    await stream.ready
    await stream.send(JSON.stringify({ displayId }))
    await flush()
    return { stream, frames }
  }
  return { client, server, subscribe, close: async () => { client.close(); await server.close() } }
}

test("viewers share one display capture and consume only the latest JPEG at their own pace", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const source = capture()
  const starts: number[] = []
  const previews = new DesktopPreviews(undefined, id => { starts.push(id); return source })
  const a = connect(previews), b = connect(previews)
  t.after(a.close); t.after(b.close)
  const first = await a.subscribe(5)
  const jpeg = Buffer.alloc(24_000, 1)
  await source.frame(jpeg)
  const second = await b.subscribe(5)
  assert.deepEqual(starts, [5])
  assert.deepEqual(first.frames, [jpeg])
  assert.deepEqual(second.frames, [jpeg])
  await first.stream.send("next")
  const changed = Buffer.of(2)
  await source.frame(changed)
  t.mock.timers.tick(999)
  await flush()
  assert.deepEqual(first.frames, [jpeg])
  t.mock.timers.tick(1)
  await flush()
  assert.deepEqual(first.frames, [jpeg, changed])
  const latest = Buffer.of(3)
  await source.frame(latest)
  assert.deepEqual(second.frames, [jpeg])
  await second.stream.send("next")
  await flush()
  assert.deepEqual(second.frames, [jpeg, latest])
  await a.server.close()
  assert.equal(source.stops(), 0)
  const sibling = b.client.open("terminal")
  await sibling.ready
  assert.equal(await b.server.closePreviews(), 1)
  await flush()
  assert.equal(source.stops(), 1)
  assert.equal(second.stream.state, "closed")
  assert.equal(sibling.state, "open")
})

test("invalid subscriptions and capture errors retire only the affected display streams", async t => {
  const first = capture(), second = capture()
  const mux = connect(new DesktopPreviews(undefined, id => id === 1 ? first : second))
  t.after(mux.close)
  const bad = await mux.subscribe(-1)
  assert.match(bad.stream.error!.message, /Invalid display ID/u)
  const a = await mux.subscribe(1), b = await mux.subscribe(2)
  first.fail(new Error("Display unplugged"))
  await flush()
  assert.match(a.stream.error!.message, /Display unplugged/u)
  assert.equal(first.stops(), 1)
  await second.frame(Buffer.of(4))
  assert.deepEqual(b.frames, [Buffer.of(4)])
  b.stream.close()
  await flush()
  assert.equal(second.stops(), 1)
})

test("losing screen capture permission retires the shared frame and blocks reuse of a live Mux grant", async t => {
  let granted = true
  const permissions = new DesktopPermissions()
  const checks = { screenCapture: async () => granted, accessibility: async () => false, fullDiskAccess: async () => null }
  permissions.initialize(checks, checks, "guided")
  await permissions.refresh()
  const source = capture()
  const mux = connect(new DesktopPreviews(permissions, () => source))
  t.after(mux.close)
  const first = await mux.subscribe(7)
  await source.frame(Buffer.of(1))
  granted = false
  await permissions.refresh()
  await flush()
  assert.equal(first.stream.state, "closed")
  assert.equal(source.stops(), 1)
  await assert.rejects(mux.client.open("preview").ready, /Screen capture permission denied/u)
})
