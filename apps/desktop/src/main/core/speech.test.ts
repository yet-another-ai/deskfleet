import { EventEmitter } from "node:events"
import type { BrowserWindow } from "electron"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { SpeechEvent } from "@deskfleet/client/speech"
import { BUNDLED_RENDERER_URL } from "../../shared/renderer-security.ts"
import { createDesktopRendererClient } from "../../renderer/src/desktop-api.ts"

const { ipcMain } = await vi.hoisted(async () => ({ ipcMain: new (await import("node:events")).EventEmitter() }))
vi.mock("electron", () => ({ ipcMain, BrowserWindow: { fromWebContents: vi.fn() } }))
vi.mock("@deskfleet/native", () => ({ createSpeech: vi.fn(), speechStatus: vi.fn() }))
import { BrowserWindow as ElectronWindow } from "electron"
import { createSpeech, speechStatus } from "@deskfleet/native"
import { createContainer, provide, start, stop } from "injeca"
import { attachMainRenderer, getMainIpc, resetDesktopIpc } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"
import { invokeSpeech } from "./speech.ts"

const closers: Array<() => Promise<void> | void> = []
beforeEach(() => vi.resetAllMocks())
afterEach(async () => { await Promise.all(closers.splice(0).map(fn => fn())); resetDesktopIpc(); ipcMain.removeAllListeners() })

function connect() {
  const mainFrame = { url: BUNDLED_RENDERER_URL }
  const ee = new EventEmitter()
  const sender = Object.assign(ee, { mainFrame, destroyed: false, isDestroyed() { return this.destroyed }, send(ch: string, p: unknown) { ee.emit("ipc-send", ch, p) } })
  attachMainRenderer({ webContents: sender } as unknown as BrowserWindow)
  const client = createDesktopRendererClient({
    platform: "darwin", locale: "en-US", includeCentral: false,
    send: (ch, p) => { ipcMain.emit(ch, { sender, senderFrame: mainFrame }, p) },
    on: (ch, fn) => { const h = (c: string, p: unknown) => { if (c === ch) fn({}, p) }; sender.on("ipc-send", h); return () => sender.off("ipc-send", h) },
  }, () => {})
  closers.push(() => client.dispose())
  const events: SpeechEvent[] = []; client.api.speech!.onEvent(e => events.push(e))
  return { sender, api: client.api.speech!, events }
}

async function fixture() {
  const window = new EventEmitter()
  vi.mocked(ElectronWindow.fromWebContents).mockReturnValue(window as unknown as BrowserWindow)
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  invokeSpeech(container)
  await start(container)
  const service = { close: () => stop(container) }
  closers.push(service.close)
  return { ...connect(), window, service }
}

function native() {
  type NativeEvent = Awaited<ReturnType<Awaited<ReturnType<typeof createSpeech>>["nextEvent"]>>
  let deliver!: (event: NativeEvent) => void
  const value = { nextEvent: vi.fn(() => new Promise<NativeEvent>(resolve => { deliver = resolve })), stop: vi.fn(async () => {}), cancel: vi.fn(async () => { deliver?.(null) }) }
  vi.mocked(createSpeech).mockResolvedValue(value as unknown as Awaited<ReturnType<typeof createSpeech>>)
  return value
}

test("rejects malformed speech locales without touching native speech", async () => {
  const { api } = await fixture()
  await expect(api.start({ sessionId: "one", locale: "invalid_locale" })).rejects.toThrow()
  expect(speechStatus).not.toHaveBeenCalled(); expect(createSpeech).not.toHaveBeenCalled()
})

test("status does not create a recognizer and delegates the requested language", async () => {
  const { api } = await fixture()
  vi.mocked(speechStatus).mockResolvedValue({ supported: true })
  await expect(api.status("en-us")).resolves.toEqual({ supported: true })
  expect(speechStatus).toHaveBeenCalledWith("en-US"); expect(createSpeech).not.toHaveBeenCalled()
})

test("another window cannot stop recording and hiding the owner releases the microphone", async () => {
  const { api, window } = await fixture(), recognition = native()
  await api.start({ sessionId: "one", locale: "en-US" })
  await connect().api.stop("one")
  expect(recognition.stop).not.toHaveBeenCalled()
  await api.stop("one"); expect(recognition.stop).toHaveBeenCalledOnce()
  window.emit("hide"); await vi.waitFor(() => expect(recognition.cancel).toHaveBeenCalledOnce())
})

test("hash and subframe navigation preserve dictation while leaving the main document cancels it", async () => {
  const { api, sender } = await fixture(), recognition = native()
  await api.start({ sessionId: "one", locale: "en-US" })
  sender.emit("did-start-navigation", {}, `${BUNDLED_RENDERER_URL}#/settings`, true, true)
  sender.emit("did-start-navigation", {}, "https://frame.test", false, false)
  await Promise.resolve(); expect(recognition.cancel).not.toHaveBeenCalled(); expect(sender.listenerCount("did-start-navigation")).toBe(1)
  sender.emit("did-start-navigation", {}, BUNDLED_RENDERER_URL, false, true)
  await vi.waitFor(() => expect(recognition.cancel).toHaveBeenCalledOnce()); expect(sender.listenerCount("did-start-navigation")).toBe(0)
})

test("closing while creation is pending cancels the native instance without delivering events", async () => {
  const { api, service, events } = await fixture(), recognition = native()
  let ready!: (value: Awaited<ReturnType<typeof createSpeech>>) => void
  vi.mocked(createSpeech).mockImplementationOnce(() => new Promise(resolve => { ready = resolve }))
  const starting = api.start({ sessionId: "one", locale: "en-US" }), closing = service.close()
  ready(recognition as unknown as Awaited<ReturnType<typeof createSpeech>>)
  await Promise.all([starting, closing])
  expect(recognition.cancel).toHaveBeenCalledOnce(); expect(recognition.nextEvent).not.toHaveBeenCalled(); expect(events).toEqual([])
})

test("native ended stops polling, detaches lifetime handlers, and allows a new dictation", async () => {
  const { api, sender, window, service, events } = await fixture(), first = native()
  first.nextEvent.mockResolvedValueOnce({ sessionId: "one", type: "ended" })
  await api.start({ sessionId: "one", locale: "en-US" })
  await vi.waitFor(() => expect(events).toContainEqual({ sessionId: "one", type: "ended" }))
  expect(first.nextEvent).toHaveBeenCalledOnce(); expect(sender.listenerCount("did-start-navigation")).toBe(0); expect(window.listenerCount("hide")).toBe(0)
  const second = native()
  await api.start({ sessionId: "two", locale: "en-US" }); expect(second.nextEvent).toHaveBeenCalledOnce()
  await service.close(); expect(second.cancel).toHaveBeenCalledOnce()
})

test("a closed native event stream ends the renderer state", async () => {
  const { api, events } = await fixture(), recognition = native()
  recognition.nextEvent.mockResolvedValueOnce(null)
  await api.start({ sessionId: "one", locale: "en-US" })
  await vi.waitFor(() => expect(events).toEqual([{ sessionId: "one", type: "ended" }]))
  expect(recognition.nextEvent).toHaveBeenCalledOnce()
})

test("a native event failure cancels capture before reporting the failure and ending", async () => {
  const { api, events } = await fixture(), recognition = native()
  recognition.nextEvent.mockRejectedValueOnce(new Error("native event failed"))
  await api.start({ sessionId: "one", locale: "en-US" })
  await vi.waitFor(() => expect(events).toHaveLength(2))
  expect(recognition.cancel).toHaveBeenCalledOnce()
  expect(events).toEqual([{ sessionId: "one", type: "error", code: "failed" }, { sessionId: "one", type: "ended" }])
})
