import { expect, test } from "vitest"
import {
  extractRemoteClipboardText,
  isViewerClosedEvent,
  mapOhosKeyCodeToDomCode,
  parseNatResponse,
  parsePortCommandMeta,
  parseViewerCommandMeta,
  serializeClosePortPeer,
  serializeInputKeyCommand,
  serializeInputWheelCommand,
  serializeTextCommitCommand,
} from "../ohos/src/main/ets/ViewerProtocol.ts"

test("parseNatResponse parses result and error payloads without ArkTS dependency", () => {
  const ok = parseNatResponse(
    JSON.stringify({
      result: {
        natType: "endpointIndependent",
        mappedAddress: "203.0.113.10:54321",
      },
    }),
  )
  expect(ok.error).toBeNull()
  expect(JSON.parse(ok.resultJson ?? "{}")).toEqual({
    natType: "endpointIndependent",
    mappedAddress: "203.0.113.10:54321",
  })

  const failed = parseNatResponse(JSON.stringify({ error: "STUN timeout" }))
  expect(failed.resultJson).toBeNull()
  expect(failed.error).toBe("STUN timeout")
})

test("parseViewerCommandMeta normalizes UI snapshot displays, codecs, and errors", () => {
  const meta = parseViewerCommandMeta(
    JSON.stringify({
      type: "ui",
      state: {
        status: "connected",
        title: "LemonBookPro",
        platform: "macos",
        codec: "hevc",
        codecPreference: "auto",
        availableCodecs: ["hevc", "h264", "pyrowave"],
        displays: [
          { id: 1, displayNumber: 1, name: "Built-in Retina Display", width: 3024, height: 1964 },
        ],
        displayId: 1,
        control: true,
        audioAvailable: true,
        audioMuted: false,
        inputReady: true,
        locale: "zh-CN",
        theme: "dark",
      },
    }),
  )

  expect(meta.type).toBe("ui")
  expect(meta.uiState).toEqual({
    status: "connected",
    title: "LemonBookPro",
    platform: "macos",
    codec: "hevc",
    codecPreference: "auto",
    availableCodecs: ["hevc", "h264", "pyrowave"],
    displays: [{ id: 1, label: "#1 · Built-in Retina Display (3024×1964)" }],
    displayId: 1,
    control: true,
    audioAvailable: true,
    audioMuted: false,
    inputReady: true,
    error: "",
    locale: "zh-CN",
    dark: true,
  })
})

test("mapOhosKeyCodeToDomCode maps HarmonyOS multimodal keycodes to DOM codes", () => {
  expect(mapOhosKeyCodeToDomCode(2000)).toBe("Digit0")
  expect(mapOhosKeyCodeToDomCode(2009)).toBe("Digit9")
  expect(mapOhosKeyCodeToDomCode(2012)).toBe("ArrowUp")
  expect(mapOhosKeyCodeToDomCode(2017)).toBe("KeyA")
  expect(mapOhosKeyCodeToDomCode(2042)).toBe("KeyZ")
  expect(mapOhosKeyCodeToDomCode(2070)).toBe("Escape")
  expect(mapOhosKeyCodeToDomCode(2076)).toBe("MetaLeft")
  expect(mapOhosKeyCodeToDomCode(2090)).toBe("F1")
  expect(mapOhosKeyCodeToDomCode(2101)).toBe("F12")
  expect(mapOhosKeyCodeToDomCode(9999)).toBeNull()
})

test("serializes viewer input, clipboard, close, and port forwarding payloads", () => {
  expect(JSON.parse(serializeInputKeyCommand("KeyC", true, false))).toEqual({
    type: "input",
    event: { type: "key", code: "KeyC", pressed: true, repeat: false },
  })
  expect(JSON.parse(serializeInputWheelCommand(0, -120))).toEqual({
    type: "input",
    event: { type: "wheel", deltaX: 0, deltaY: -120 },
  })
  expect(JSON.parse(serializeTextCommitCommand("你好", "macos"))).toEqual({
    type: "text",
    text: "你好",
    pasteCode: "MetaLeft",
    pasteShift: false,
  })
  expect(JSON.parse(serializeTextCommitCommand("hello", "linux"))).toEqual({
    type: "text",
    text: "hello",
    pasteCode: "ControlLeft",
    pasteShift: false,
  })
  expect(extractRemoteClipboardText(JSON.stringify({ type: "clipboard", text: "copied" }))).toBe(
    "copied",
  )
  expect(isViewerClosedEvent(JSON.stringify({ type: "closed" }))).toBe(true)
  expect(isViewerClosedEvent(JSON.stringify({ type: "ready" }))).toBe(false)
  expect(parsePortCommandMeta(JSON.stringify({ op: "create", peerId: "peer-1" }))).toEqual({
    op: "create",
    peerId: "peer-1",
  })
  expect(JSON.parse(serializeClosePortPeer("peer-1"))).toEqual({
    op: "close",
    peerId: "peer-1",
  })
})
