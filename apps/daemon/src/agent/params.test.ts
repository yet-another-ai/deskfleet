import assert from "node:assert/strict"
import test from "node:test"
import { messageContent } from "./params.ts"

test("messageContent accepts a nonempty text block", () => {
  assert.deepEqual(messageContent([{ type: "text", text: "hello" }]), [{ type: "text", text: "hello" }])
})

test("messageContent accepts an image-only message", () => {
  const image = { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" }
  assert.deepEqual(messageContent([image]), [image])
})

test("messageContent accepts a resource_link-only message", () => {
  const link = { type: "resource_link", uri: "file:///tmp/notes.txt", name: "notes.txt", size: 5 }
  assert.deepEqual(messageContent([link]), [link])
})

test("messageContent accepts mixed attachments without text", () => {
  const blocks = [
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
    { type: "resource_link", uri: "file:///tmp/notes.txt", name: "notes.txt", mimeType: "text/plain", size: 5 },
  ]
  assert.deepEqual(messageContent(blocks), blocks)
})

test("messageContent still rejects empty text and empty payloads", () => {
  assert.throws(() => messageContent([]), /A message is required/u)
  assert.throws(() => messageContent([{ type: "text", text: "   " }]), /Only nonempty text messages are supported/u)
  assert.throws(() => messageContent([{ type: "unknown" }]), /Only nonempty text messages are supported/u)
})
