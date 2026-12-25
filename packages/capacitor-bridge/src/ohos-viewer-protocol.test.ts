import { expect, test } from "vitest"
import {
  OhosRemoteDesktopInput,
  parseControlEffectsJson,
  serializeClipboardCommand,
  serializePauseInputCommand,
  serializeSessionChangedAction,
} from "../ohos/src/main/ets/RemoteDesktopInput.ts"
import {
  clampPageCaptureCropRegion,
  clearBridgeBackHandler,
  clearBridgeViewerHost,
  clearSessionState,
  createDefaultViewerUiEnvelope,
  dispatchBridgeBackPress,
  extractRemoteClipboardText,
  isBridgeFullscreenPresented,
  isViewerClosedEvent,
  mapAsciiCharToDomCode,
  mapOhosKeyCodeToDomCode,
  normalizeSessionId,
  parseNatResponse,
  parsePortCommandMeta,
  parseViewerUiCommand,
  serializeClosePortPeer,
  serializeInputWheelCommand,
  serializePresentationChangedEvent,
  serializeTextCommitCommand,
  setBridgeBackHandler,
  setBridgeViewerPresentation,
  setSessionUiEnvelope,
  subscribeBridgeViewerPresentation,
  subscribeSessionUiEnvelope,
  type ViewerPresentationSnapshot,
  type ViewerUiEnvelope,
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

test("parseViewerUiCommand extracts UI envelope metadata and preserves raw JSON for NSH controls", () => {
  const state = {
    status: "connected",
    title: "LemonBookPro",
    platform: "macos",
    codec: "hevc",
    codecPreference: "auto",
    availableCodecs: ["hevc", "h264", "pyrowave"],
    displays: [{ id: 1, displayNumber: 1, name: "Built-in Retina Display", width: 3024, height: 1964 }],
    displayId: 1,
    control: true,
    audioAvailable: true,
    audioMuted: false,
    inputReady: true,
    secureAttention: true,
    locale: "zh-CN",
    theme: "dark",
  }
  const envelope = parseViewerUiCommand(JSON.stringify({ type: "ui", state }))
  expect(envelope).not.toBeNull()
  expect(envelope).toEqual({
    rawJson: JSON.stringify(state),
    status: "connected",
    platform: "macos",
    displayId: 1,
    control: true,
    inputReady: true,
    secureAttention: true,
    dark: true,
  })
  expect(parseViewerUiCommand(JSON.stringify({ type: "other" }))).toBeNull()
})

test("mapOhosKeyCodeToDomCode and mapAsciiCharToDomCode map HarmonyOS keys to DOM codes", () => {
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

  expect(mapAsciiCharToDomCode("c")).toBe("KeyC")
  expect(mapAsciiCharToDomCode("7")).toBe("Digit7")
  expect(mapAsciiCharToDomCode("/")).toBe("Slash")
  expect(mapAsciiCharToDomCode("你")).toBeNull()
})

test("serializes viewer input, clipboard, close, and port forwarding payloads", () => {
  expect(JSON.parse(serializeInputWheelCommand(0, -120))).toEqual({
    type: "input",
    event: { type: "wheel", deltaX: 0, deltaY: -120 },
  })
  expect(JSON.parse(serializeTextCommitCommand("你好", "MetaLeft", false))).toEqual({
    type: "text",
    text: "你好",
    pasteCode: "MetaLeft",
    pasteShift: false,
  })
  expect(JSON.parse(serializeTextCommitCommand("hello", "ControlLeft", true))).toEqual({
    type: "text",
    text: "hello",
    pasteCode: "ControlLeft",
    pasteShift: true,
  })
  expect(JSON.parse(serializePauseInputCommand(true))).toEqual({ type: "pauseInput", paused: true })
  expect(JSON.parse(serializeClipboardCommand("copied"))).toEqual({ type: "clipboard", text: "copied" })
  expect(JSON.parse(serializeSessionChangedAction(false, true))).toEqual({
    type: "sessionChanged",
    value: { wasEnabled: false, displayChanged: true },
  })
  expect(extractRemoteClipboardText(JSON.stringify({ type: "clipboard", text: "copied" }))).toBe("copied")
  expect(isViewerClosedEvent(JSON.stringify({ type: "closed" }))).toBe(true)
  expect(isViewerClosedEvent(JSON.stringify({ type: "closeRequested" }))).toBe(true)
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

test("OhosRemoteDesktopInput dispatches one-shot Hacker modifier chords, paste sync, and text commits", () => {
  const commands: string[] = []
  const sequences: unknown[] = []
  let pasteSynced = 0
  const input = new OhosRemoteDesktopInput(
    cmd => commands.push(cmd),
    seq => sequences.push(JSON.parse(seq)),
    () => {
      pasteSynced += 1
    },
  )
  input.enabled = true
  input.pasteCode = "MetaLeft"

  const effects = parseControlEffectsJson(
    JSON.stringify([
      { type: "modifiers", value: [true, false, false, false] },
      { type: "chord", value: ["ControlLeft", "AltLeft", "Delete"] },
      { type: "emit", value: { type: "selectDisplay", displayId: 2 } },
    ]),
  )
  expect(effects[0]?.modifiers).toEqual([true, false, false, false])
  expect(effects[1]?.chordCodes).toEqual(["ControlLeft", "AltLeft", "Delete"])
  expect(JSON.parse(effects[2]?.emitJson ?? "{}")).toEqual({ type: "selectDisplay", displayId: 2 })

  input.setModifiers([true, false, false, false])
  input.commitText("v")
  expect(pasteSynced).toBe(1)
  expect(input.modifiers).toEqual([false, false, false, false])
  expect(sequences).toEqual([
    [
      { type: "key", code: "ControlLeft", pressed: true, repeat: false },
      { type: "key", code: "KeyV", pressed: true, repeat: false },
      { type: "key", code: "KeyV", pressed: false, repeat: false },
      { type: "key", code: "ControlLeft", pressed: false, repeat: false },
    ],
  ])

  input.commitText("你好")
  input.secure = true
  input.commitText("P@ss1")
  expect(commands.map(c => JSON.parse(c))).toEqual([
    { type: "text", text: "你好", pasteCode: "MetaLeft", pasteShift: false },
    { type: "text", text: "P@ss1", pasteCode: "MetaLeft", pasteShift: false, secure: true },
  ])
})

test("clampPageCaptureCropRegion scales CSS rects by density, applies drawable origin, and clamps to snapshot bounds", () => {
  expect(clampPageCaptureCropRegion(10, 20, 100, 50, 3, 0, 72, 1200, 2600)).toEqual({
    x: 30,
    y: 132,
    width: 300,
    height: 150,
  })
  expect(clampPageCaptureCropRegion(-10, -5, 500, 1000, 2, 10, 20, 400, 300)).toEqual({
    x: 10,
    y: 20,
    width: 390,
    height: 280,
  })
  expect(clampPageCaptureCropRegion(null, null, null, null, 2, 0, 40, 800, 600)).toEqual({
    x: 0,
    y: 40,
    width: 800,
    height: 560,
  })
  expect(clampPageCaptureCropRegion(500, 500, 20, 20, 2, 0, 0, 400, 400)).toBeNull()
  expect(clampPageCaptureCropRegion(0, 0, 0, 50, 2, 0, 0, 400, 400)).toBeNull()
})

test("multi-session protocol helpers isolate per-session UI state and bridge presentation", () => {
  expect(normalizeSessionId("  session-a  ")).toBe("session-a")
  expect(normalizeSessionId("")).toBe("default")
  expect(normalizeSessionId(null)).toBe("default")
  expect(JSON.parse(serializePresentationChangedEvent("drawer"))).toEqual({
    type: "presentationChanged",
    presentation: "drawer",
  })

  const seenA: ViewerUiEnvelope[] = []
  const seenB: ViewerUiEnvelope[] = []
  const unsubA = subscribeSessionUiEnvelope("s-a", env => seenA.push(env))
  const unsubB = subscribeSessionUiEnvelope("s-b", env => seenB.push(env))
  const envA = { ...createDefaultViewerUiEnvelope(), status: "connected", displayId: 2 }
  setSessionUiEnvelope("s-a", envA)
  expect(seenA.at(-1)?.displayId).toBe(2)
  expect(seenB.at(-1)?.displayId).toBe(0)
  unsubA()
  unsubB()
  clearSessionState("s-a")
  clearSessionState("s-b")

  const presentations: ViewerPresentationSnapshot[] = []
  const unsubPres = subscribeBridgeViewerPresentation("bridge-1", snap => presentations.push(snap))
  setBridgeViewerPresentation("bridge-1", { sessionId: "s-a", inDrawer: true })
  expect(presentations.at(-1)).toEqual({ sessionId: "s-a", inDrawer: true })
  expect(isBridgeFullscreenPresented("bridge-1")).toBe(false)
  setBridgeViewerPresentation("bridge-1", { sessionId: "s-a", inDrawer: false })
  expect(isBridgeFullscreenPresented("bridge-1")).toBe(true)

  const staleBack = (): boolean => false
  const activeBack = (): boolean => true
  setBridgeBackHandler("bridge-1", staleBack)
  setBridgeBackHandler("bridge-1", activeBack)
  clearBridgeBackHandler("bridge-1", staleBack)
  expect(dispatchBridgeBackPress("bridge-1")).toBe(true)
  clearBridgeBackHandler("bridge-1", activeBack)
  expect(dispatchBridgeBackPress("bridge-1")).toBe(false)

  unsubPres()
  clearBridgeViewerHost("bridge-1")
})
