import { client as platformClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia } from "pinia"
import { ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../i18n/index.ts"
import { router } from "../router/index.ts"
import { deferred, mockDesktopApi, stubWebRtc, TestPeer } from "../test/desktop-media.ts"
import DesktopView from "./DesktopView.vue"
import { selectOption } from "../test/controls.ts"
import { accountSessionKey } from "../composables/useAccountSession.ts"
import { relayFailureMessage, type RelayDeniedReason } from "@deskfleet/client/relay"
import { HttpError } from "@deskfleet/client/http-central"

const originalApi = platformClient.desktop
const originalPlatform = platformClient.platform
let mock: ReturnType<typeof mockDesktopApi>
const wrappers: VueWrapper[] = []
const fullscreenCleanups: (() => void)[] = []
async function mountDesktop(machineId = "local-daemon", openSettings?: (section: string) => void, props: { initialDisplayId?: number; autoConnect?: boolean } = {}) {
  const wrapper = mount(DesktopView, {
    props: { machineId, ...props },
    attachTo: document.body,
    global: { plugins: [createPinia(), router, i18n], provide: openSettings ? { [accountSessionKey as symbol]: { openSettings, localMachineId: ref("local-daemon") } } : {} },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}
function button(wrapper: VueWrapper, label: string) {
  return wrapper.findAll("button").find((entry) => entry.text() === label)!
}
function expectInputChannels(peer: TestPeer) {
  expect(peer.createDataChannel.mock.calls).toEqual([
    ["deskfleet-input", { ordered: true }],
    ["deskfleet-pointer", { ordered: false, maxRetransmits: 0 }],
    ["deskfleet-clipboard", { ordered: true }],
  ])
}
/** reka-ui 2.12 loads PopoverContent through defineAsyncComponent — flush before querying it. */
async function openStreamSettings(wrapper: VueWrapper): Promise<void> {
  await wrapper.get('[aria-label="Stream settings"]').trigger("click")
  await flushPromises()
}
async function connectDesktop() {
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  const track = { stop: vi.fn() } as unknown as MediaStreamTrack
  peer.ontrack?.({ track })
  peer.changeState("connected")
  await flushPromises()
  return { wrapper, peer, track }
}
function mockFullscreen(stage: Element) {
  let fullscreenElement: Element | null = null
  const originalElement = Object.getOwnPropertyDescriptor(document, "fullscreenElement")
  const originalExit = Object.getOwnPropertyDescriptor(document, "exitFullscreen")
  const change = (element: Element | null) => {
    fullscreenElement = element
    stage.dispatchEvent(new Event("fullscreenchange"))
  }
  const request = vi.fn(async () => { change(stage) })
  const exit = vi.fn(async () => { change(null) })
  Object.defineProperty(stage, "requestFullscreen", { value: request })
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenElement })
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit })
  fullscreenCleanups.push(() => {
    if (originalElement) Object.defineProperty(document, "fullscreenElement", originalElement)
    else Reflect.deleteProperty(document, "fullscreenElement")
    if (originalExit) Object.defineProperty(document, "exitFullscreen", originalExit)
    else Reflect.deleteProperty(document, "exitFullscreen")
  })
  return { request, exit, change }
}
beforeEach(() => {
  stubWebRtc()
  mock = mockDesktopApi()
  platformClient.desktop = mock.api
  platformClient.platform = originalPlatform
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue()
  const sources = new WeakMap<HTMLMediaElement, MediaProvider | null>()
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "set").mockImplementation(function (this: HTMLMediaElement, value) {
    sources.set(this, value)
  })
  vi.spyOn(HTMLMediaElement.prototype, "srcObject", "get").mockImplementation(function (this: HTMLMediaElement) {
    return sources.get(this) ?? null
  })
})
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  for (const cleanup of fullscreenCleanups.splice(0).reverse()) cleanup()
  platformClient.desktop = originalApi
  platformClient.platform = originalPlatform
  vi.unstubAllGlobals()
})

test("opening an overview preview connects the selected display with audio and control by default", async () => {
  await mountDesktop("local-daemon", undefined, { initialDisplayId: 2, autoConnect: true })
  const peer = TestPeer.instances[0]!
  expect(peer).toBeDefined()
  expectInputChannels(peer)
  expect(mock.api.offer).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ audio: true }))
  peer.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenCalledExactlyOnceWith({ sessionId: expect.any(String), displayId: 2, control: true, audio: true })
})

test.each([false, true])("does not automatically connect a different display if the overview display disappeared (native=%s)", async native => {
  const openNative = vi.fn(async () => {})
  if (native) platformClient.desktop.openNative = openNative
  await mountDesktop("local-daemon", undefined, { initialDisplayId: 99, autoConnect: true })
  expect(TestPeer.instances).toHaveLength(0)
  expect(openNative).not.toHaveBeenCalled()
})

test.each([[65537, 65539], [3, 4]])("display labels use list numbers while selection keeps capture IDs %s and %s", async (firstId, secondId) => {
  mock.api.capabilities.mockResolvedValue({
    displays: [firstId, secondId].map(id => ({ id, width: 1920, height: 1080, refreshRateHz: 60, codecs: ["h264"] })),
    audio: false,
  })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  expect(wrapper.get('[role="combobox"][aria-label="Display"]').text()).toContain("Display 1 · 1920 × 1080")
  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 1920 × 1080")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ displayId: secondId }))
})

test("display options show the host's number and monitor name", async () => {
  mock.api.capabilities.mockResolvedValue({ displays: [{
    id: 65537, displayNumber: 2, name: "Dell U2723QE (DP-1)",
    width: 3840, height: 2160, refreshRateHz: 60, codecs: ["h264"],
  }], audio: false })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  expect(wrapper.get('[role="combobox"][aria-label="Display"]').text()).toContain("Display 2 · Dell U2723QE (DP-1) · 3840 × 2160")
})

test.each(["darwin", "win32", "linux", "web"] as const)("Connect opens the selected display in the %s native host without a browser peer", async platform => {
  platformClient.platform = platform
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  const wrapper = await mountDesktop("local-daemon", undefined, { initialDisplayId: 2 })
  expect(wrapper.find("[data-native-desktop]").exists()).toBe(false)
  expect(wrapper.find('[aria-label="Stream settings"]').exists()).toBe(platform === "web")
  expect(wrapper.find("[data-move-controls]").exists()).toBe(platform === "web")
  if (platform === "web") await openStreamSettings(wrapper)
  expect(wrapper.find("[data-desktop-codec]").exists()).toBe(false)
  expect(wrapper.find("[data-desktop-audio]").exists()).toBe(false)
  expect(wrapper.find("[data-desktop-reverse-scroll]").exists()).toBe(false)
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 2, control: true, locale: "en-US", theme: "light" })
  expect(TestPeer.instances).toHaveLength(0)
  expect(mock.api.offer).not.toHaveBeenCalled()
  expect(mock.api.start).not.toHaveBeenCalled()
})

test("native desktop launch chooses an available display without a web settings toolbar", async () => {
  platformClient.platform = "darwin"
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  const capabilities = await mock.api.capabilities()
  capabilities.displays[0]!.codecs = []
  mock.api.capabilities.mockResolvedValue(capabilities)
  const wrapper = await mountDesktop()
  expect(wrapper.find('[aria-label="Stream settings"]').exists()).toBe(false)
  await button(wrapper, "Connect").trigger("click")
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 2, control: true, locale: "en-US", theme: "light" })
})

test("native mobile retains display and control selection before launching its surface", async () => {
  platformClient.platform = "web"
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  await wrapper.get("[data-desktop-control]").trigger("click")
  await button(wrapper, "Connect").trigger("click")
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 2, control: false, locale: "en-US", theme: "light" })
})

test("native desktop opens an explicitly selected unsupported display so its window can handle recovery", async () => {
  platformClient.platform = "darwin"
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  const capabilities = await mock.api.capabilities()
  capabilities.displays[0]!.codecs = []
  mock.api.capabilities.mockResolvedValue(capabilities)
  const wrapper = await mountDesktop("local-daemon", undefined, { initialDisplayId: 1, autoConnect: true })
  expect(wrapper.find('[aria-label="Stream settings"]').exists()).toBe(false)
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 1, control: true, locale: "en-US", theme: "light" })
})

test.each(["av1", "h265"] as const)("native window remains available for a %s-only display", async codec => {
  vi.stubGlobal("RTCRtpReceiver", { getCapabilities: () => ({ codecs: [] }) })
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  mock.api.capabilities.mockResolvedValueOnce({ displays: [{ id: 1, width: 1920, height: 1080, refreshRateHz: 60, codecs: [codec] }], audio: false })
  const wrapper = await mountDesktop()
  expect(button(wrapper, "Connect").attributes("disabled")).toBeUndefined()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledWith({ displayId: 1, control: true, locale: "en-US", theme: "light" })
})

test("native startup failures remain visible and allow retry", async () => {
  const openNative = vi.fn(async () => {}).mockRejectedValueOnce(new Error("No hardware decoder"))
  platformClient.desktop.openNative = openNative
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(wrapper.text()).toContain("Could not open the desktop window")
  expect(wrapper.text()).toContain("No hardware decoder")
  expect(button(wrapper, "Connect").attributes("disabled")).toBeUndefined()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledTimes(2)
  expect(wrapper.text()).not.toContain("No hardware decoder")
  expect(mock.api.offer).not.toHaveBeenCalled()
})

test("browser and PWA hosts without a native viewer connect through browser WebRTC", async () => {
  platformClient.platform = "web"
  const wrapper = await mountDesktop()
  expect(wrapper.find("[data-native-desktop]").exists()).toBe(false)
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledOnce()
  expect(TestPeer.instances).toHaveLength(1)
})

test("a pending native launch prevents duplicate connections", async () => {
  const opening = deferred<void>()
  const openNative = vi.fn(() => opening.promise)
  platformClient.desktop.openNative = openNative
  const wrapper = await mountDesktop()
  const connect = button(wrapper, "Connect")
  await connect.trigger("click")
  expect(connect.attributes("disabled")).toBeDefined()
  expect(wrapper.get('[role="status"]').text()).toBe("Opening native desktop window…")
  await connect.trigger("click")
  expect(openNative).toHaveBeenCalledOnce()
  expect(mock.api.offer).not.toHaveBeenCalled()
  opening.resolve()
  await flushPromises()
  expect(connect.attributes("disabled")).toBeUndefined()
})

test("opening an overview preview opens its selected display in the native viewer", async () => {
  const openNative = vi.fn(async () => {})
  platformClient.desktop.openNative = openNative
  await mountDesktop("local-daemon", undefined, { initialDisplayId: 2, autoConnect: true })
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 2, control: true, locale: "en-US", theme: "light" })
  expect(mock.api.offer).not.toHaveBeenCalled()
  expect(TestPeer.instances).toHaveLength(0)
})

test("discovers displays without capturing, then connects with the automatic codec", async () => {
  const wrapper = await mountDesktop()
  expect(wrapper.get('[role="status"]').text()).toBe("Choose a display and connect to start sharing.")
  await openStreamSettings(wrapper)
  await flushPromises()
  expect(wrapper.findAll('[role="combobox"]')).toHaveLength(1)
  const display = wrapper.get('[role="combobox"][aria-label="Display"]')
  expect(wrapper.get("[data-desktop-codec]").text()).toBe("Video codec: AV1")
  expect(wrapper.get('[data-desktop-audio]').attributes("aria-checked")).toBe("true")
  expect(mock.api.offer).not.toHaveBeenCalled()
  expect(mock.api.start).not.toHaveBeenCalled()

  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledWith(expect.objectContaining({ codec: "av1", audio: true }))
  expect(wrapper.get('[role="status"]').text()).toBe("Connecting with AV1…")
  expect(button(wrapper, "Disconnect").exists()).toBe(true)
  expect(display.attributes("disabled")).toBeUndefined()

  const peer = TestPeer.instances[0]!
  const track = { stop: vi.fn() } as unknown as MediaStreamTrack
  peer.ontrack?.({ track })
  peer.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ displayId: 2 }))
  expect(wrapper.get('[role="status"]').text()).toBe("Connected · AV1")
  expect((wrapper.get("video").element as HTMLVideoElement).srcObject).toBeTruthy()
  expect(wrapper.find('[aria-label="Full screen"]').exists()).toBe(true)
  await button(wrapper, "Disconnect").trigger("click")
  await flushPromises()
  expect((wrapper.get("video").element as HTMLVideoElement).srcObject).toBeNull()
  expect(track.stop).toHaveBeenCalledTimes(1)
})

test("selects HEVC ahead of H264 when the display has no AV1 encoder", async () => {
  mock.api.capabilities.mockResolvedValueOnce({
    displays: [{ id: 1, width: 1920, height: 1080, refreshRateHz: 60, codecs: ["h264", "h265"] }],
    audio: false,
  })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  expect(wrapper.get("[data-desktop-codec]").text()).toBe("Video codec: HEVC")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledWith(expect.objectContaining({ codec: "h265" }))
  expect(wrapper.get('[role="status"]').text()).toBe("Connecting with HEVC…")
})

test("audio follows capability support without losing the enabled default after refreshing", async () => {
  const supported = await mock.api.capabilities()
  mock.api.capabilities.mockResolvedValueOnce({ ...supported, audio: false })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  expect(wrapper.find("[data-desktop-audio]").exists()).toBe(false)
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: false }))
  expect((wrapper.get("video").element as HTMLVideoElement).muted).toBe(true)
  await button(wrapper, "Disconnect").trigger("click")
  await flushPromises()
  await button(wrapper, "Refresh displays").trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-desktop-audio]").attributes("aria-checked")).toBe("true")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ audio: true }))
})

test("audio switches on the existing peer without interrupting video, fullscreen, or paused control", async () => {
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  await button(wrapper, "Pause control").trigger("click")
  const stage = wrapper.get("[data-desktop-stage]").element
  const { exit } = mockFullscreen(stage)
  const media = (wrapper.get("video").element as HTMLVideoElement).srcObject
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await openStreamSettings(wrapper)
  await wrapper.get("[data-desktop-audio]").trigger("click")
  await flushPromises()
  const muted = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  expect(muted).toMatchObject({ type: "configure", audio: false, control: true })
  peer.input.onmessage?.({ data: JSON.stringify({ type: "configured", requestId: muted.requestId, control: true, audio: false }) })
  await flushPromises()
  expect(button(wrapper, "Resume control")).toBeDefined()
  expect((wrapper.get("video").element as HTMLVideoElement).muted).toBe(true)

  await wrapper.get("[data-desktop-audio]").trigger("click")
  await flushPromises()
  expect(JSON.parse(peer.input.send.mock.calls.at(-1)![0])).toMatchObject({ type: "configure", audio: true, control: true })
  expect((wrapper.get("video").element as HTMLVideoElement).muted).toBe(false)
  expect((wrapper.get("video").element as HTMLVideoElement).srcObject).toBe(media)
  expect(mock.api.offer).toHaveBeenCalledOnce()
  expect(mock.api.start).toHaveBeenCalledOnce()
  expect(peer.close).not.toHaveBeenCalled()
  expect(exit).not.toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(stage)
})

test("control switches on the existing peer, releasing held keys and waiting for enable acknowledgment", async () => {
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  await openStreamSettings(wrapper)
  await wrapper.get("video").trigger("keydown", { code: "ControlLeft" })
  await wrapper.get("[data-desktop-control]").trigger("click")
  await flushPromises()
  expect(peer.input.send).toHaveBeenCalledWith(JSON.stringify({ type: "input", epoch: 2, event: { type: "releaseAll" } }))
  const disabled = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  expect(disabled).toMatchObject({ type: "configure", control: false })
  expect(wrapper.get("video").attributes("tabindex")).toBe("-1")
  peer.input.onmessage?.({ data: JSON.stringify({ type: "configured", requestId: disabled.requestId, control: false, audio: true }) })
  await wrapper.get("[data-desktop-control]").trigger("click")
  await flushPromises()
  expect(wrapper.get("video").attributes("tabindex")).toBe("-1")
  const enabled = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  expect(enabled).toMatchObject({ type: "configure", control: true })
  peer.input.onmessage?.({ data: JSON.stringify({ type: "configured", requestId: enabled.requestId, control: true, audio: true }) })
  await flushPromises()
  expect(wrapper.get("video").attributes("tabindex")).toBe("0")
  expect(mock.api.offer).toHaveBeenCalledOnce()
  expect(mock.api.start).toHaveBeenCalledOnce()
  expect(peer.close).not.toHaveBeenCalled()
})

test("a rejected live setting remains retryable while the video keeps playing", async () => {
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  await openStreamSettings(wrapper)
  await wrapper.get("[data-desktop-control]").trigger("click")
  await flushPromises()
  const request = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  peer.input.onmessage?.({ data: JSON.stringify({ type: "configurationError", requestId: request.requestId, control: false, audio: true, error: "Could not release control" }) })
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain("Could not apply desktop settings")
  expect(wrapper.get('[role="status"]').text()).toBe("Connected · AV1")
  await button(wrapper, "Try again").trigger("click")
  await flushPromises()
  const retry = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  expect(retry).toMatchObject({ type: "configure", control: false })
  expect(retry.requestId).not.toBe(request.requestId)
  peer.input.onmessage?.({ data: JSON.stringify({ type: "configured", requestId: retry.requestId, control: false, audio: true }) })
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(mock.api.offer).toHaveBeenCalledOnce()
  expect(peer.close).not.toHaveBeenCalled()
})

test("changing displays while connected automatically negotiates the new display's codec", async () => {
  const capabilities = await mock.api.capabilities()
  capabilities.displays[1]!.codecs = ["h264"]
  mock.api.capabilities.mockResolvedValue(capabilities)
  const { wrapper, peer } = await connectDesktop()
  await openStreamSettings(wrapper)
  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  await flushPromises()
  expect(peer.close).toHaveBeenCalledOnce()
  expect(mock.api.offer).toHaveBeenLastCalledWith(expect.objectContaining({ codec: "h264", audio: true }))
  TestPeer.instances.at(-1)!.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenLastCalledWith(expect.objectContaining({ displayId: 2, control: true }))
  expect(wrapper.get("[data-desktop-codec]").text()).toBe("Video codec: H.264")
})

test("an incompatible display keeps the current stream and a valid selection can still switch automatically", async () => {
  const capabilities = await mock.api.capabilities()
  capabilities.displays.push({ id: 3, width: 1280, height: 720, refreshRateHz: 60, codecs: [] })
  mock.api.capabilities.mockResolvedValue(capabilities)
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  const media = (wrapper.get("video").element as HTMLVideoElement).srcObject
  await openStreamSettings(wrapper)
  await wrapper.get("[data-desktop-audio]").trigger("click")
  await flushPromises()
  const pending = JSON.parse(peer.input.send.mock.calls.at(-1)![0])
  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 3 · 1280 × 720")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain("The selected video codec is unavailable.")
  expect(wrapper.get('[role="status"]').text()).toBe("Connected · AV1")
  expect((wrapper.get("video").element as HTMLVideoElement).srcObject).toBe(media)
  expect(peer.close).not.toHaveBeenCalled()
  expect(mock.api.close).not.toHaveBeenCalled()

  peer.input.configured(pending.requestId, true)
  await flushPromises()
  expect(wrapper.get('[role="combobox"][aria-label="Display"]').text()).toContain("Display 3")
  expect(wrapper.get('[role="alert"]').text()).toContain("The selected video codec is unavailable.")

  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 1 · 1920 × 1080")
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(mock.api.offer).toHaveBeenCalledOnce()
  expect(peer.close).not.toHaveBeenCalled()

  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  await flushPromises()
  expect(peer.close).toHaveBeenCalledOnce()
  TestPeer.instances.at(-1)!.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenLastCalledWith(expect.objectContaining({ displayId: 2 }))
  expect(wrapper.get('[role="status"]').text()).toBe("Connected · AV1")
})

test("fullscreen keeps the desktop toolbar available and follows browser exit events", async () => {
  const { wrapper } = await connectDesktop()
  const stage = wrapper.get("[data-desktop-stage]").element
  const { request, exit, change } = mockFullscreen(stage)
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  expect(request).toHaveBeenCalledTimes(1)
  expect(stage.contains(wrapper.get('[aria-label="Exit full screen"]').element)).toBe(true)
  expect(stage.contains(button(wrapper, "Disconnect").element)).toBe(true)
  await wrapper.get('[aria-label="Exit full screen"]').trigger("click")
  await flushPromises()
  expect(exit).toHaveBeenCalledTimes(1)
  expect(wrapper.find('[aria-label="Full screen"]').exists()).toBe(true)

  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  change(null) // The browser also exits fullscreen when the user presses Escape.
  await flushPromises()
  expect(wrapper.find('[aria-label="Full screen"]').exists()).toBe(true)
})

test("encoder fallback keeps fullscreen while the stream is briefly empty", async () => {
  const { wrapper } = await connectDesktop()
  const stage = wrapper.get("[data-desktop-stage]").element
  const { exit } = mockFullscreen(stage)
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  const closed = deferred<void>()
  mock.api.close.mockReturnValueOnce(closed.promise)
  mock.emit({ sessionId: mock.api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder reset", reason: "encoder" })
  await flushPromises()
  expect(exit).not.toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(stage)
  // The replacement codec starts after the old peer closes. Fullscreen stays through that empty gap.
  expect(wrapper.get('[role="status"]').text()).toBe("Connecting with AV1…")

  closed.resolve()
  await flushPromises()
  expect(wrapper.get('[role="status"]').text()).toBe("Connecting with HEVC…")
  expect(exit).not.toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(stage)
  const next = TestPeer.instances.at(-1)!
  next.ontrack?.({ track: { stop: vi.fn() } as unknown as MediaStreamTrack })
  next.changeState("connected")
  await flushPromises()
  expect(exit).not.toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(stage)

  await button(wrapper, "Disconnect").trigger("click")
  await flushPromises()
  expect(exit).toHaveBeenCalled()
  expect(document.fullscreenElement).toBeNull()
})

test("hiding Desktop during encoder fallback still exits fullscreen", async () => {
  const { wrapper } = await connectDesktop()
  const stage = wrapper.get("[data-desktop-stage]").element
  const { exit } = mockFullscreen(stage)
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  const closed = deferred<void>()
  mock.api.close.mockReturnValueOnce(closed.promise)
  mock.emit({ sessionId: mock.api.offer.mock.calls[0]![0].sessionId, kind: "error", error: "encoder reset", reason: "encoder" })
  await flushPromises()
  expect(exit).not.toHaveBeenCalled()
  await wrapper.setProps({ visible: false })
  await flushPromises()
  expect(exit).toHaveBeenCalled()
  expect(document.fullscreenElement).toBeNull()
  closed.resolve()
})

test("resuming the page retries a lost desktop stream", async () => {
  const { wrapper, peer } = await connectDesktop()
  peer.changeState("failed")
  await flushPromises()
  expect(button(wrapper, "Connect").attributes("disabled")).toBeUndefined()
  mock.api.offer.mockClear()
  window.dispatchEvent(new Event("online"))
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledOnce()
})

test("hiding Desktop exits its fullscreen stage while disconnecting the stream", async () => {
  const { wrapper, peer, track } = await connectDesktop()
  const { exit } = mockFullscreen(wrapper.get("[data-desktop-stage]").element)
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  await wrapper.setProps({ visible: false })
  await flushPromises()
  expect(exit).toHaveBeenCalled()
  expect(document.fullscreenElement).toBeNull()
  expect(peer.close).toHaveBeenCalledOnce()
  expect(track.stop).toHaveBeenCalledOnce()
  expect(wrapper.find('[aria-label="Exit full screen"]').exists()).toBe(false)
})

test("a fullscreen request completing after Desktop is hidden exits immediately", async () => {
  const { wrapper } = await connectDesktop()
  const stage = wrapper.get("[data-desktop-stage]").element
  const { request, exit, change } = mockFullscreen(stage)
  const entering = deferred<void>()
  request.mockImplementation(async () => { await entering.promise; change(stage) })
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await wrapper.setProps({ visible: false })
  await flushPromises()
  expect(exit).not.toHaveBeenCalled()

  entering.resolve()
  await flushPromises()
  expect(exit).toHaveBeenCalled()
  expect(document.fullscreenElement).toBeNull()
  expect(wrapper.find('[aria-label="Exit full screen"]').exists()).toBe(false)
})

test.each(["disconnect", "connection loss"])("%s keeps a manual fullscreen exit when automatic exit fails", async reason => {
  const { wrapper, peer } = await connectDesktop()
  const stage = wrapper.get("[data-desktop-stage]").element
  const { exit, change } = mockFullscreen(stage)
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  exit.mockRejectedValue(new Error("Could not exit fullscreen"))
  if (reason === "disconnect") await button(wrapper, "Disconnect").trigger("click")
  else peer.changeState("failed")
  await flushPromises()
  expect(exit).toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(stage)
  expect((wrapper.get("video").element as HTMLVideoElement).srcObject).toBeNull()
  expect(wrapper.get('[aria-label="Exit full screen"]').isVisible()).toBe(true)

  exit.mockImplementation(async () => { change(null) })
  await wrapper.get('[aria-label="Exit full screen"]').trigger("click")
  await flushPromises()
  expect(document.fullscreenElement).toBeNull()
  expect(wrapper.find('[aria-label="Exit full screen"]').exists()).toBe(false)
})

test("hiding Desktop does not exit fullscreen owned by another element", async () => {
  const { wrapper } = await connectDesktop()
  const { exit, change } = mockFullscreen(wrapper.get("[data-desktop-stage]").element)
  const other = document.createElement("div")
  change(other)
  await wrapper.setProps({ visible: false })
  await flushPromises()
  expect(exit).not.toHaveBeenCalled()
  expect(document.fullscreenElement).toBe(other)
})

test("fullscreen failures are visible and a successful retry clears the error", async () => {
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.ontrack?.({ track: { stop: vi.fn() } as unknown as MediaStreamTrack })
  peer.changeState("connected")
  await flushPromises()

  const request = vi.fn().mockRejectedValueOnce(new Error("Fullscreen denied")).mockResolvedValue(undefined)
  Object.defineProperty(wrapper.get("[data-desktop-stage]").element, "requestFullscreen", { value: request })
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe("Could not change full screen mode.")
  await wrapper.get('[aria-label="Full screen"]').trigger("click")
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

test("switching displays selects a codec supported by that display's GPU", async () => {
  mock.api.capabilities.mockResolvedValueOnce({
    displays: [
      { id: 1, width: 1920, height: 1080, refreshRateHz: 60, codecs: ["h264", "h265", "av1"] },
      { id: 2, width: 2560, height: 1440, refreshRateHz: 60, codecs: ["h264"] },
      { id: 3, width: 1280, height: 720, refreshRateHz: 60, codecs: [] },
    ],
    audio: false,
  })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  expect(wrapper.get("[data-desktop-codec]").text()).toBe("Video codec: AV1")
  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  expect(wrapper.get("[data-desktop-codec]").text()).toBe("Video codec: H.264")
  expect(wrapper.get('[role="status"]').text()).toBe("Choose a display and connect to start sharing.")

  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 3 · 1280 × 720")
  expect(wrapper.find("[data-desktop-codec]").exists()).toBe(false)
  expect(button(wrapper, "Connect").attributes("disabled")).toBeDefined()
  expect(wrapper.get('[role="status"]').text()).toBe("No compatible video codec is available in Electron.")

  await selectOption(wrapper, '[role="combobox"][aria-label="Display"]', "Display 2 · 2560 × 1440")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledWith(expect.objectContaining({ codec: "h264" }))
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ displayId: 2 }))
})

test("an unavailable daemon remains reachable through refresh", async () => {
  mock.api.target.mockRejectedValueOnce(new Error("No daemon discovery file"))
  const wrapper = await mountDesktop()
  expect(wrapper.get('[role="alert"]').text()).toContain("The local daemon is unavailable.")
  expect(wrapper.get("details").attributes("open")).toBeUndefined()
  expect(wrapper.get("pre").text()).toBe("No daemon discovery file")
  expect(button(wrapper, "Connect").attributes("disabled")).toBeDefined()
  expect(mock.api.capabilities).not.toHaveBeenCalled()
  await button(wrapper, "Refresh displays").trigger("click")
  await flushPromises()
  expect(button(wrapper, "Connect").attributes("disabled")).toBeUndefined()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

test("reports unsupported capture, missing displays, and incompatible codecs", async () => {
  mock.api.target.mockResolvedValueOnce({ id: "local-daemon", name: "linux-host", online: true, desktop: false })
  const unsupported = await mountDesktop()
  expect(unsupported.get('[role="status"]').text()).toBe("Screen capture is unavailable on this machine.")
  expect(mock.api.capabilities).not.toHaveBeenCalled()

  mock.api.capabilities.mockResolvedValueOnce({ displays: [], audio: false })
  const headless = await mountDesktop()
  expect(headless.get('[role="status"]').text()).toBe("test-host has no display to share.")
  expect(button(headless, "Connect").attributes("disabled")).toBeDefined()

  vi.spyOn(RTCRtpReceiver, "getCapabilities").mockReturnValue({ codecs: [], headerExtensions: [] })
  const incompatible = await mountDesktop()
  expect(incompatible.get('[role="status"]').text()).toBe("No compatible video codec is available in Electron.")
  expect(button(incompatible, "Connect").attributes("disabled")).toBeDefined()
})

test("an unknown machine never starts a real daemon connection", async () => {
  const wrapper = await mountDesktop("machine-development-box")
  expect(wrapper.get('[role="status"]').text()).toBe("This machine does not exist.")
  expect(button(wrapper, "Connect")).toBeUndefined()
  expect(mock.api.target).not.toHaveBeenCalled()
  expect(mock.api.offer).not.toHaveBeenCalled()
  expect(wrapper.find("video").exists()).toBe(false)
})

test("capture errors are visible and the connection can be retried", async () => {
  mock.api.start.mockRejectedValueOnce(new Error("Screen recording permission denied"))
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  TestPeer.instances[0]!.changeState("connected")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain("The desktop connection failed.")
  expect(wrapper.get('[role="alert"]').text()).not.toContain(i18n.global.t("errors.desktopUnlockHint"))
  expect(wrapper.get("details").attributes("open")).toBeUndefined()
  expect(wrapper.get("pre").text()).toBe("Screen recording permission denied")
  expect(button(wrapper, "Connect").attributes("disabled")).toBeUndefined()
  expect(mock.api.close).toHaveBeenCalledTimes(1)
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledTimes(2)
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

test("a rejected input shows a dismissible notice while the desktop stays connected", async () => {
  const { wrapper, peer, track } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  const video = wrapper.get("video").element as HTMLVideoElement
  video.focus()
  peer.input.onmessage?.({ data: JSON.stringify({ type: "inputError", error: "Secure attention is unsupported" }) })
  await flushPromises()

  const notice = wrapper.get("[data-desktop-input-error]")
  expect(notice.attributes("role")).toBe("status")
  expect(notice.attributes("aria-live")).toBe("polite")
  expect(notice.text()).toContain("Input action failed")
  expect(notice.text()).toContain("The desktop is still connected.")
  expect(notice.get("pre").text()).toBe("Secure attention is unsupported")
  expect(document.activeElement).toBe(video)
  expect(video.srcObject).not.toBeNull()
  expect(peer.close).not.toHaveBeenCalled()
  expect(track.stop).not.toHaveBeenCalled()
  expect(mock.api.close).not.toHaveBeenCalled()

  await notice.get("button").trigger("click")
  expect(wrapper.find("[data-desktop-input-error]").exists()).toBe(false)
  expect(document.activeElement).toBe(video)
  expect(button(wrapper, "Disconnect")).toBeDefined()
})

test("an Accessibility failure explains the host fix and offers view-only fallback", async () => {
  const error = Object.assign(new Error("desktop control needs Accessibility permission on the remote Mac"), { reason: "accessibility" as const })
  mock.api.start.mockRejectedValueOnce(error)
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  TestPeer.instances[0]!.changeState("connected")
  TestPeer.instances[0]!.input.onerror?.()
  await flushPromises()

  const alert = wrapper.get('[role="alert"]')
  expect(alert.text()).toContain("Mouse and keyboard control could not start.")
  expect(alert.text()).toContain("System Settings → Privacy & Security → Accessibility")
  expect(alert.text()).toContain("fully quit and reopen DeskFleet")
  expect(alert.text()).toContain("Screen sharing can still work without control.")
  expect(button(wrapper, "Retry control")).toBeDefined()

  await button(wrapper, "Connect without control").trigger("click")
  await flushPromises()
  expect(mock.api.offer).toHaveBeenCalledTimes(2)
  expectInputChannels(TestPeer.instances[1]!)
  TestPeer.instances[1]!.changeState("connected")
  await flushPromises()
  expect(mock.api.start).toHaveBeenLastCalledWith(expect.not.objectContaining({ control: true }))
})

test("a connection failure without diagnostics still suggests unlocking the machine", async () => {
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  TestPeer.instances[0]!.changeState("failed")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("errors.desktopUnlockHint"))
  expect(wrapper.find("details").exists()).toBe(false)
})

test("desktop discovery authentication failures retain the sign-in guidance", async () => {
  mock.api.capabilities.mockRejectedValueOnce(new HttpError(401, "Session expired"))
  const wrapper = await mountDesktop()
  expect(wrapper.get('[role="alert"]').text()).toContain(i18n.global.t("errors.unauthorized.description"))
  expect(wrapper.get('[role="alert"]').text()).not.toContain(i18n.global.t("errors.desktopUnlockHint"))
  expect(wrapper.get("pre").text()).toBe("Session expired")
})

test.each<RelayDeniedReason>(["free_plan", "turn_quota_exhausted", "metering_unavailable"])("%s presents the relay recovery action after direct connection fails", async reason => {
  Object.assign(mock.api, { connectionFailure: () => relayFailureMessage(reason), connectionFailureReason: () => reason })
  const openSettings = vi.fn()
  const wrapper = await mountDesktop("local-daemon", openSettings)
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  TestPeer.instances[0]!.changeState("failed")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).not.toContain(i18n.global.t("errors.desktopUnlockHint"))
  const billing = button(wrapper, i18n.global.t("errors.viewBilling"))
  if (reason === "metering_unavailable") expect(billing).toBeUndefined()
  else {
    await billing.trigger("click")
    expect(openSettings).toHaveBeenCalledExactlyOnceWith("plans")
  }
})

test("changing machine routes cancels an in-flight offer", async () => {
  const answer = deferred<{ sdp: string }>()
  mock.api.offer.mockReturnValue(answer.promise)
  const wrapper = await mountDesktop()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  await wrapper.setProps({ machineId: "machine-development-box" })
  await flushPromises()
  expect(mock.api.close).toHaveBeenCalledTimes(1)
  answer.resolve({ sdp: "late-answer" })
  await flushPromises()
  expect(mock.api.start).not.toHaveBeenCalled()
  expect(mock.api.close).toHaveBeenCalledTimes(2)
  expect(wrapper.find("video").exists()).toBe(false)
})

test("stream settings open from the floating toolbar and close with Escape", async () => {
  const wrapper = await mountDesktop()
  const trigger = wrapper.get('[aria-label="Stream settings"]')
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  await trigger.trigger("click")
  await flushPromises()
  const panel = wrapper.get('[role="dialog"]')
  expect(trigger.attributes("aria-expanded")).toBe("true")
  await panel.trigger("keydown", { key: "Escape" })
  await flushPromises()
  expect(wrapper.find('[role="dialog"]').exists()).toBe(false)
  expect(trigger.attributes("aria-expanded")).toBe("false")
})

test("the floating toolbar moves by keyboard and drag, stays inside the stage, and opens settings toward the open side", async () => {
  const wrapper = await mountDesktop()
  const size = (element: Element, sizes: Record<string, number>) => {
    for (const [key, value] of Object.entries(sizes)) Object.defineProperty(element, key, { configurable: true, value })
  }
  size(wrapper.get("[data-desktop-stage]").element, { clientWidth: 800, clientHeight: 600 })
  const handle = wrapper.get("[data-move-controls]")
  const toolbar = handle.element.parentElement!
  size(toolbar, { offsetWidth: 200, offsetHeight: 40 })
  vi.spyOn(handle.element, "setPointerCapture").mockImplementation(() => {})

  await handle.trigger("keydown", { key: "ArrowLeft" })
  expect([toolbar.style.left, toolbar.style.top]).toEqual(["588px", "12px"])
  await expect.poll(() => toolbar.style.left, { timeout: 2000 }).toBe("572px")

  await handle.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 600, clientY: 20 })
  await handle.trigger("pointermove", { pointerId: 1, clientX: -400, clientY: 520 })
  await handle.trigger("pointerup", { pointerId: 1 })
  expect([toolbar.style.left, toolbar.style.top]).toEqual(["12px", "512px"])
  await handle.trigger("pointermove", { pointerId: 1, clientX: 300, clientY: 300 })
  expect(toolbar.style.left).toBe("12px")

  // Grip preventDefault + explicit focus: keep IME/video from losing to body, still enable nudge.
  const gripDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, pointerId: 3, clientX: 20, clientY: 20 })
  handle.element.dispatchEvent(gripDown)
  expect(gripDown.defaultPrevented).toBe(true)
  expect(document.activeElement).toBe(handle.element)
  await handle.trigger("pointerup", { pointerId: 3 })
  const padding = new PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })
  toolbar.dispatchEvent(padding)
  expect(padding.defaultPrevented).toBe(true)

  await openStreamSettings(wrapper)
  await flushPromises()
  expect(wrapper.get('[role="dialog"]').attributes("data-align")).toBe("start")
})

test("control is enabled by default and can pause with held keys released while video stays connected", async () => {
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  const checkbox = wrapper.get("[data-desktop-control]")
  expect(checkbox.attributes("aria-checked")).toBe("true")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  expect(mock.api.start).toHaveBeenCalledWith(expect.objectContaining({ control: true }))
  expect(checkbox.attributes("disabled")).toBeUndefined()
  const video = wrapper.get("video")
  expect(video.attributes("tabindex")).toBe("0")
  await video.trigger("keydown", { code: "ControlLeft" })
  await button(wrapper, "Pause control").trigger("click")
  expect(peer.input.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", epoch: 2, event: { type: "releaseAll" } }))
  expect(video.attributes("tabindex")).toBe("-1")
  expect(peer.close).not.toHaveBeenCalled()
  await button(wrapper, "Resume control").trigger("click")
  expect(video.attributes("tabindex")).toBe("0")
})

test("Windows secure attention uses the authorized input channel only when control is ready and active", async () => {
  mock.api.capabilities.mockResolvedValue({ ...await mock.api.capabilities(), secureAttention: true })
  mock.api.target.mockResolvedValue({ id: "local-daemon", name: "windows-host", online: true, desktop: true, platform: "win32" })
  const wrapper = await mountDesktop()
  expect(wrapper.find("[data-desktop-secure-attention]").exists()).toBe(false)
  await openStreamSettings(wrapper)
  await flushPromises()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await flushPromises()
  const secureAttention = wrapper.get("[data-desktop-secure-attention]")
  expect(secureAttention.text()).toBe("Send Ctrl+Alt+Del")
  expect(secureAttention.attributes("disabled")).toBeDefined()
  await secureAttention.trigger("click")
  expect(peer.input.send).not.toHaveBeenCalled()
  peer.input.ready()
  await flushPromises()
  expect(secureAttention.attributes("disabled")).toBeUndefined()
  await secureAttention.trigger("click")
  expect(peer.input.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "input", epoch: 1, event: { type: "secureAttention" } }))
  expect(document.activeElement).toBe(wrapper.get("video").element)
  await button(wrapper, "Pause control").trigger("click")
  expect(secureAttention.attributes("disabled")).toBeDefined()
  await secureAttention.trigger("click")
  expect(peer.input.send).toHaveBeenCalledTimes(1)
  await button(wrapper, "Resume control").trigger("click")
  await secureAttention.trigger("click")
  expect(peer.input.send.mock.calls.map(([message]) => JSON.parse(message))).toEqual([
    { type: "input", epoch: 1, event: { type: "secureAttention" } },
    { type: "input", epoch: 2, event: { type: "secureAttention" } },
  ])
  peer.input.onmessage?.({ data: JSON.stringify({ type: "error", error: "Windows software Secure Attention Sequence policy must allow services." }) })
  await flushPromises()
  expect(wrapper.text()).toContain("Windows software Secure Attention Sequence policy must allow services.")
  expect(wrapper.find("[data-desktop-secure-attention]").exists()).toBe(false)
})

test("a Windows view-only connection never exposes secure attention", async () => {
  mock.api.capabilities.mockResolvedValue({ ...await mock.api.capabilities(), secureAttention: true })
  mock.api.target.mockResolvedValue({ id: "local-daemon", name: "windows-host", online: true, desktop: true, platform: "win32" })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await wrapper.get("[data-desktop-control]").trigger("click")
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  await flushPromises()
  expect(wrapper.find("[data-desktop-secure-attention]").exists()).toBe(false)
  expectInputChannels(peer)
})

test.each(["linux", "darwin", undefined])("secure attention is unavailable for target platform %s", async platform => {
  mock.api.capabilities.mockResolvedValue({ ...await mock.api.capabilities(), secureAttention: true })
  mock.api.target.mockResolvedValue({ id: "local-daemon", name: "other-host", online: true, desktop: true, platform })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  expect(wrapper.find("[data-desktop-secure-attention]").exists()).toBe(false)
  expect(peer.input.send).not.toHaveBeenCalled()
})

test.each([false, undefined])("Windows hides secure attention when the service capability is %s", async secureAttention => {
  mock.api.target.mockResolvedValue({ id: "local-daemon", name: "windows-host", online: true, desktop: true, platform: "win32" })
  mock.api.capabilities.mockResolvedValue({ ...await mock.api.capabilities(), secureAttention })
  const wrapper = await mountDesktop()
  await openStreamSettings(wrapper)
  await flushPromises()
  await button(wrapper, "Connect").trigger("click")
  await flushPromises()
  const peer = TestPeer.instances[0]!
  peer.changeState("connected")
  peer.input.ready()
  await flushPromises()
  expect(wrapper.find("[data-desktop-secure-attention]").exists()).toBe(false)
  expect(peer.input.send).not.toHaveBeenCalled()
})

test("reverse mouse scrolling flips wheel deltas without reconnecting", async () => {
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  const video = wrapper.get("video").element as HTMLVideoElement
  Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } })
  vi.spyOn(video, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 960, height: 540 } as DOMRect)
  const wheel = (deltaX: number, deltaY: number) => {
    const event = new WheelEvent("wheel", { deltaX, deltaY, cancelable: true })
    Object.defineProperties(event, { clientX: { value: 480 }, clientY: { value: 270 } })
    video.dispatchEvent(event)
  }

  wheel(12, -24)
  expect(JSON.parse(peer.input.send.mock.calls.at(-1)![0])).toEqual({ type: "input", epoch: 1, event: { type: "wheel", deltaX: 12, deltaY: -24 }, pointer: { x: 0.5, y: 0.5 } })

  await openStreamSettings(wrapper)
  const checkbox = wrapper.get("[data-desktop-reverse-scroll]")
  expect(checkbox.attributes("aria-checked")).toBe("false")
  await checkbox.trigger("click")
  expect(checkbox.attributes("aria-checked")).toBe("true")
  expect(TestPeer.instances).toHaveLength(1)

  wheel(12, -24)
  expect(JSON.parse(peer.input.send.mock.calls.at(-1)![0])).toEqual({ type: "input", epoch: 2, event: { type: "wheel", deltaX: -12, deltaY: 24 }, pointer: { x: 0.5, y: 0.5 } })
})

test("clipboard sharing syncs in both directions when control is active and can be toggled in stream settings", async () => {
  const readText = vi.fn(async () => "initial baseline")
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { readText, writeText },
  })
  const { wrapper, peer } = await connectDesktop()
  peer.input.ready()
  await flushPromises()
  expect(peer.clipboard.send).not.toHaveBeenCalled()

  readText.mockResolvedValue("from browser")
  window.dispatchEvent(new Event("focus"))
  await flushPromises()
  expect(peer.clipboard.send).not.toHaveBeenCalled()
  peer.clipboard.open()
  expect(peer.clipboard.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "clipboard", text: "from browser", epoch: 0, sequence: 1 }))
  expect(peer.input.send).not.toHaveBeenCalled()

  peer.clipboard.onmessage?.({ data: JSON.stringify({ type: "clipboard", text: "from remote host" }) })
  await flushPromises()
  expect(writeText).toHaveBeenCalledExactlyOnceWith("from remote host")

  await openStreamSettings(wrapper)
  const checkbox = wrapper.get("[data-desktop-clipboard]")
  expect(checkbox.attributes("aria-checked")).toBe("true")
  await checkbox.trigger("click")
  expect(checkbox.attributes("aria-checked")).toBe("false")

  peer.clipboard.onmessage?.({ data: JSON.stringify({ type: "clipboard", text: "blocked while unchecked" }) })
  await flushPromises()
  expect(writeText).toHaveBeenCalledTimes(1)
})

test("remote textInputFocus auto-opens the mobile input bar and can be toggled in stream settings", async () => {
  const originalMatchMedia = window.matchMedia
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === "(any-pointer: coarse)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  try {
    const { wrapper, peer } = await connectDesktop()
    peer.input.ready()
    await flushPromises()

    peer.input.onmessage?.({ data: JSON.stringify({ type: "textInputFocus", focused: true, secure: false }) })
    await flushPromises()
    expect(wrapper.find("[data-desktop-input-bar]").exists()).toBe(true)

    peer.input.onmessage?.({ data: JSON.stringify({ type: "textInputFocus", focused: false, secure: false }) })
    await flushPromises()
    expect(wrapper.find("[data-desktop-input-bar]").exists()).toBe(false)

    await openStreamSettings(wrapper)
    const checkbox = wrapper.get("[data-desktop-auto-keyboard]")
    expect(checkbox.attributes("aria-checked")).toBe("true")
    await checkbox.trigger("click")
    expect(checkbox.attributes("aria-checked")).toBe("false")

    peer.input.onmessage?.({ data: JSON.stringify({ type: "textInputFocus", focused: true, secure: false }) })
    await flushPromises()
    expect(wrapper.find("[data-desktop-input-bar]").exists()).toBe(false)
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia })
  }
})

test("mobile keyboard stays open when settings, pointer mode, or the video take a tap", async () => {
  const originalMatchMedia = window.matchMedia
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => ({
      matches: query === "(any-pointer: coarse)",
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  })
  try {
    const { wrapper, peer } = await connectDesktop()
    peer.input.ready()
    await flushPromises()
    peer.input.onmessage?.({ data: JSON.stringify({ type: "textInputFocus", focused: true, secure: false }) })
    await flushPromises()
    const editor = wrapper.get("textarea").element as HTMLTextAreaElement
    expect(document.activeElement).toBe(editor)

    const settings = wrapper.get('[aria-label="Stream settings"]')
    const settingsDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
    settings.element.dispatchEvent(settingsDown)
    expect(settingsDown.defaultPrevented).toBe(true)

    const pointerMode = wrapper.get("[data-desktop-pointer-mode]")
    const modeDown = new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
    pointerMode.element.dispatchEvent(modeDown)
    expect(modeDown.defaultPrevented).toBe(true)

    const video = wrapper.get("video").element as HTMLVideoElement
    Object.defineProperties(video, { videoWidth: { value: 1920 }, videoHeight: { value: 1080 } })
    vi.spyOn(video, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, x: 0, y: 0, toJSON: () => ({}) })
    vi.spyOn(video, "setPointerCapture").mockImplementation(() => {})
    vi.spyOn(video, "hasPointerCapture").mockReturnValue(false)
    video.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, pointerType: "touch", clientX: 400, clientY: 300, bubbles: true, cancelable: true }))
    await flushPromises()
    expect(wrapper.find("[data-desktop-input-bar]").exists()).toBe(true)
    expect(document.activeElement).toBe(editor)
  } finally {
    Object.defineProperty(window, "matchMedia", { configurable: true, value: originalMatchMedia })
  }
})
