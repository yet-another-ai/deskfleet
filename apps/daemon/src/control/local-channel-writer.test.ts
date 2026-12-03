import assert from "node:assert/strict"
import { Writable } from "node:stream"
import test from "node:test"
import { LOCAL_CHANNEL_BUFFER_BYTES, LOCAL_CHANNEL_BUFFER_MESSAGES, MAX_LOCAL_MESSAGE_BYTES } from "@deskfleet/protocol/control"
import { LocalChannelWriter } from "./local-channel-writer.ts"

test("small frames use a bounded message window and only release their own credit once", async () => {
  const data: string[] = []
  const writer = new LocalChannelWriter(new Writable({
    write(chunk, _encoding, done) { data.push(JSON.parse(chunk).event.data); done() },
  }))
  await assert.rejects(writer.send("agent", Buffer.alloc(MAX_LOCAL_MESSAGE_BYTES + 1), false), /too large/)
  for (let i = 0; i < LOCAL_CHANNEL_BUFFER_MESSAGES; i++) await writer.send("agent", Buffer.from("a"), true)
  const next = writer.send("agent", Buffer.from("next"), true)
  const other = writer.send("terminal", Buffer.from("other"), true)
  const count = LOCAL_CHANNEL_BUFFER_MESSAGES
  writer.acknowledge("terminal", 2)
  assert.equal(data.length, count)
  writer.acknowledge("agent", 2)
  await next
  assert.equal(data.at(-1), "next")
  writer.acknowledge("agent", 2)
  assert.equal(data.length, count + 1)

  const revoked = assert.rejects(writer.send("agent", Buffer.from("revoked"), true), /closed/)
  writer.close("agent")
  await Promise.all([other, revoked])
  assert.equal(data.at(-1), "other")
  assert.equal(data.length, count + 2)

  for (let i = 1; i < count; i++) await writer.send("terminal", Buffer.from("t"), true)
  const disconnected = assert.rejects(writer.send("terminal", Buffer.from("closed"), true), /closed/)
  writer.close()
  await disconnected
})

test("socket drain wakes local output blocked behind a control response", async () => {
  const writes: string[] = []
  const socket = new Writable({ write(chunk, _encoding, done) { writes.push(chunk.toString()); done() } })
  const writer = new LocalChannelWriter(socket)
  socket.cork()
  socket.write(Buffer.alloc(LOCAL_CHANNEL_BUFFER_BYTES))
  const sending = writer.send("agent", Buffer.from("hello"), true)
  assert.equal(socket.writableLength, LOCAL_CHANNEL_BUFFER_BYTES)
  socket.uncork()
  await sending
  assert.equal(JSON.parse(writes[1]!).event.data, "hello")
})
