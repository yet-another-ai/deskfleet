import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import {
  acceptDesktopInput, answerDesktopInput, decodeDesktopInput, DesktopInputUnavailableError,
  encodeDesktopInput, offerDesktopInput, selectDesktopInput, type DesktopInputPacket,
} from "./desktop-input.ts"

const sdp = "v=0\r\na=fingerprint:sha-256 AA:BB\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"
const noProbe = async (): Promise<string> => { throw new Error("unexpected legacy version lookup") }

test("one session attribute selects a mutual profile without modifying media or consulting the version", async () => {
  for (const original of [sdp, sdp.replaceAll("\r\n", "\n")]) {
    const offer = offerDesktopInput(original)
    assert.equal(offer.replace(/a=deskfleet-input:.*\r?\n/u, ""), original)
    const selected = acceptDesktopInput(offer)
    assert.equal(selected, "protobuf-v1")
    assert.equal(await selectDesktopInput(answerDesktopInput(original, selected), noProbe), selected)
    assert.equal(acceptDesktopInput(offer.replace("protobuf-v1", "future")), "json-split")
    assert.equal(acceptDesktopInput(offer.replace("protobuf-v1 json-split", "future")), "json-single")
    assert.equal(acceptDesktopInput(offer.replace("protobuf-v1 json-split json-single", "future")), "none")
  }
})

test("only an absent attribute permits a legacy lookup, and an unknown version cannot enable input", async () => {
  assert.equal(acceptDesktopInput(sdp), undefined)
  assert.equal(await selectDesktopInput(sdp, async () => "0.33.0"), "json-single")
  assert.equal(await selectDesktopInput(sdp, async () => "0.34.0"), "json-split")
  await assert.rejects(selectDesktopInput(sdp, async () => "0.35.0"), DesktopInputUnavailableError)
  await assert.rejects(selectDesktopInput(answerDesktopInput(sdp, "none"), noProbe), DesktopInputUnavailableError)
  await assert.rejects(selectDesktopInput(sdp, async () => { throw new Error("access denied") }), /access denied/)
  await assert.rejects(selectDesktopInput(offerDesktopInput(sdp), noProbe), /selection/)
  await assert.rejects(selectDesktopInput(sdp + "a=deskfleet-input:json-single\r\n", noProbe), /negotiation/)
  assert.throws(() => offerDesktopInput(offerDesktopInput(sdp)), /Duplicate/)
})

test("browser and native viewer share the same desktop input bytes and barriers", () => {
  const fixtures: { packet: DesktopInputPacket; bytes: number[] }[] = JSON.parse(
    readFileSync(new URL("../../../proto/fixtures/desktop-input.json", import.meta.url), "utf8"))
  for (const { packet, bytes } of fixtures) {
    assert.deepEqual([...encodeDesktopInput(packet)], bytes)
    assert.deepEqual(decodeDesktopInput(Uint8Array.from(bytes)), packet)
  }
})

test("unknown metadata is harmless but missing events, incomplete updates and unsafe counters are rejected", () => {
  const release = { type: "input", epoch: 1, event: { type: "releaseAll" } } as const
  const encoded = encodeDesktopInput(release)
  assert.deepEqual(decodeDesktopInput(Uint8Array.of(...encoded, 0x98, 0x06, 7)), release)
  assert.throws(() => decodeDesktopInput(Uint8Array.of(0x98, 0x06, 7)), /Unknown/)
  assert.throws(() => decodeDesktopInput(Uint8Array.of(0x52, 0)), /update/)
  assert.throws(() => decodeDesktopInput(Uint8Array.of(0x5a, 0)), /position/)
  assert.throws(() => decodeDesktopInput(Uint8Array.of(...encoded, 0x10, 1)), /sequence/)
  assert.throws(() => decodeDesktopInput(Uint8Array.of(...encoded, 8, 128, 128, 128, 128, 128, 128, 128, 16)), /overflow/)
})

test("protobuf-v1 encodes and decodes layout-independent direct text events", () => {
  const packet = { type: "input", epoch: 3, event: { type: "text", text: "p@ss-密码é" } } as const
  const encoded = encodeDesktopInput(packet)
  assert.deepEqual(decodeDesktopInput(encoded), packet)
})
