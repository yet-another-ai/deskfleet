import { create, fromBinary, toBinary, type MessageInitShape } from "@bufbuild/protobuf"
import { InputSchema } from "./generated/deskfleet/desktop/v1/input_pb.ts"

// A profile also fixes channel labels, ordering, epoch rules and host replies.
// Keep both JSON profiles until their removal is explicitly approved.
const profiles = ["protobuf-v1", "json-split", "json-single"] as const
export type DesktopInputProtocol = typeof profiles[number]
const attribute = "a=deskfleet-input:"

function advertised(sdp: string): string[] | undefined {
  const lines = sdp.split(/\r?\n/u)
  const attributes = lines.filter(line => line.startsWith(attribute))
  if (!attributes.length) return
  const firstMedia = lines.findIndex(line => line.startsWith("m="))
  if (attributes.length !== 1 || firstMedia < 0 || lines.indexOf(attributes[0]!) > firstMedia) {
    throw new Error("Invalid desktop input negotiation")
  }
  return attributes[0]!.slice(attribute.length).split(" ")
}

// Session-level extension travels over the existing authenticated signaling path.
// Preserve media sections, ICE bindings and the exact SDP line endings.
function advertise(sdp: string, value: string): string {
  if (advertised(sdp)) throw new Error("Duplicate desktop input negotiation")
  return sdp.replace(/(\r?\n)m=/u, `$1${attribute}${value}$1m=`)
}

export function offerDesktopInput(sdp: string): string {
  return advertise(sdp, profiles.join(" "))
}

export class DesktopInputUnavailableError extends Error {
  constructor() { super("No compatible desktop input protocol. Update the remote machine or connect without control.") }
}

export function acceptDesktopInput(offer: string): DesktopInputProtocol | "none" | undefined {
  const offered = advertised(offer)
  if (!offered) return
  return profiles.find(value => offered.includes(value)) ?? "none"
}

export function answerDesktopInput(answer: string, selected: DesktopInputProtocol | "none"): string {
  return advertise(answer, selected)
}

export async function selectDesktopInput(sdp: string, legacyVersion: () => Promise<string>): Promise<DesktopInputProtocol> {
  const selected = advertised(sdp)
  if (selected) {
    if (selected.length === 1 && selected[0] === "none") throw new DesktopInputUnavailableError()
    const profile = profiles.find(value => selected.length === 1 && selected[0] === value)
    if (!profile) throw new Error("Invalid desktop input protocol selection")
    return profile
  }
  // Both releases acknowledge control with exactly {type:"ready"}. Never
  // probe with real input, retry a failed action, or infer a profile from time.
  const version = await legacyVersion()
  if (/^0\.33\.\d+$/u.test(version)) return "json-single"
  if (/^0\.34\.\d+$/u.test(version)) return "json-split"
  throw new DesktopInputUnavailableError()
}

export type DesktopPointerButton = 0 | 1 | 2 | 3 | 4
type Position = { x: number; y: number }

/** Display-relative coordinates in [0, 1], wheel deltas in CSS pixels and physical DOM keys. */
export type DesktopInputMessage =
  | { type: "pointerMove"; x: number; y: number }
  | { type: "pointerButton"; button: DesktopPointerButton; pressed: boolean; x: number; y: number }
  | { type: "wheel"; deltaX: number; deltaY: number }
  | { type: "key"; code: string; pressed: boolean; repeat: boolean }
  | { type: "secureAttention" }
  | { type: "clipboard"; text: string }
  | { type: "text"; text: string }
  | { type: "releaseAll" }

export type DesktopInputPacket =
  | { type: "input"; epoch: number; event: DesktopInputMessage; pointer?: Position; clipboard?: number }
  | (Extract<DesktopInputMessage, { type: "pointerMove" | "clipboard" }> & { epoch: number; sequence: number })

type Init = MessageInitShape<typeof InputSchema>

function action(event: DesktopInputMessage): Init["event"] {
  switch (event.type) {
    case "key": return { case: "key", value: { code: event.code, pressed: event.pressed, repeat: event.repeat } }
    case "pointerButton": return { case: "pointerButton", value: {
      button: event.button, pressed: event.pressed, position: { x: event.x, y: event.y },
    } }
    case "wheel": return { case: "wheel", value: { deltaX: event.deltaX, deltaY: event.deltaY } }
    case "secureAttention": return { case: "secureAttention", value: {} }
    case "releaseAll": return { case: "releaseAll", value: {} }
    case "text": return { case: "text", value: event.text }
    default: throw new Error("Desktop update cannot be an ordered action")
  }
}

export function encodeDesktopInput(packet: DesktopInputPacket): Uint8Array {
  const input: Init = { epoch: BigInt(packet.epoch) }
  if (packet.type === "input") {
    input.event = action(packet.event)
    input.pointer = packet.pointer
    if (packet.clipboard !== undefined) input.clipboard = BigInt(packet.clipboard)
  } else {
    input.sequence = BigInt(packet.sequence)
    input.event = packet.type === "clipboard" ? { case: "clipboardText", value: packet.text }
      : { case: "pointerMove", value: { x: packet.x, y: packet.y } }
  }
  return toBinary(InputSchema, create(InputSchema, input))
}

function counter(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Desktop input counter overflow")
  return Number(value)
}

// Normalize only known events. The daemon applies the same channel, ordering,
// authorization, position and paste checks to both split-channel encodings.
export function decodeDesktopInput(bytes: Uint8Array): Record<string, unknown> {
  const { epoch, sequence, event, pointer, clipboard } = fromBinary(InputSchema, bytes, { readUnknownFields: false })
  const packet: Record<string, unknown> = { epoch: counter(epoch) }
  if (event.case === "pointerMove" || event.case === "clipboardText") {
    if (sequence === undefined || pointer || clipboard !== undefined) throw new Error("Invalid desktop input update")
    packet.sequence = counter(sequence)
    return event.case === "pointerMove"
      ? { ...packet, type: "pointerMove", x: event.value.x, y: event.value.y }
      : { ...packet, type: "clipboard", text: event.value }
  }
  if (sequence !== undefined) throw new Error("Unexpected desktop input sequence")
  packet.type = "input"
  if (pointer) packet.pointer = { x: pointer.x, y: pointer.y }
  if (clipboard !== undefined) packet.clipboard = counter(clipboard)
  const type = event.case
  switch (type) {
    case "key": {
      const { code, pressed, repeat } = event.value
      packet.event = { type, code, pressed, repeat }
      break
    }
    case "pointerButton": {
      const { button, pressed, position } = event.value
      if (!position) throw new Error("Missing desktop pointer position")
      packet.event = { type, button, pressed, x: position.x, y: position.y }
      break
    }
    case "wheel": {
      const { deltaX, deltaY } = event.value
      packet.event = { type, deltaX, deltaY }
      break
    }
    case "secureAttention":
    case "releaseAll": packet.event = { type }; break
    case "text": packet.event = { type, text: event.value }; break
    default: throw new Error("Unknown desktop input event")
  }
  return packet
}
