import { config, mount } from "@vue/test-utils"
import type { TerminalKeyboardApi, TerminalKeyboardInputEvent } from "@deskfleet/client/terminal-keyboard"
import { resolveTerminalTheme } from "@deskfleet/client/terminal-theme"
import { createContainer, provide, start } from "injeca"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent, nextTick, ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { pluginContainerInjectionKey, terminalKeyboardApiKey } from "../../sdk/index.ts"
import { APPEARANCE_STORAGE_KEY, useAppearanceStore } from "../../stores/appearance.ts"
import { deferred } from "../../test/desktop-media.ts"
import * as scheduling from "../../services/yield-to-main.ts"

let pinia: ReturnType<typeof createPinia>
const savedPlugins = [...config.global.plugins]
beforeEach(() => {
  localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  pinia = createPinia()
  setActivePinia(pinia)
  config.global.plugins = [i18n]
  webglFactory = () => new FakeWebglAddon()
})
afterEach(() => { config.global.plugins = [...savedPlugins]; disposePinia(pinia); localStorage.removeItem(APPEARANCE_STORAGE_KEY) })

const terminals: FakeTerminal[] = []
const fits: { fit: ReturnType<typeof vi.fn> }[] = []
const ligatureAddons: { dispose: ReturnType<typeof vi.fn> }[] = []
const webglAddons: FakeWebglAddon[] = []
const imageAddons: FakeImageAddon[] = []
let webglFactory: () => FakeWebglAddon = () => new FakeWebglAddon()

class FakeWebglAddon {
  dispose = vi.fn()
  loseContext = vi.fn()
  lost: () => void = () => {}
  onContextLoss = vi.fn((listener: () => void) => { this.lost = listener })
  // Mirrors @xterm/addon-webgl internals used to force-release the GPU context.
  _renderer = {
    _gl: {
      getExtension: vi.fn((name: string) => name === "WEBGL_lose_context" ? { loseContext: this.loseContext } : null),
    },
  }
  constructor() { webglAddons.push(this) }
}

class FakeImageAddon {
  dispose = vi.fn()
  options: Record<string, unknown>
  constructor(options: Record<string, unknown> = {}) {
    this.options = options
    imageAddons.push(this)
  }
}

class FakeTerminal {
  element: HTMLElement | undefined
  textarea: HTMLTextAreaElement | undefined
  options: Record<string, unknown>
  cols = 100
  rows = 30
  buffer = { active: { length: 1, viewportY: 0, baseY: 0, getLine: () => ({ isWrapped: false, translateToString: () => "terminal line" }) } }
  modes = { applicationCursorKeysMode: false }
  selection = ""
  hasSelection = vi.fn(() => Boolean(this.selection))
  getSelection = vi.fn(() => this.selection)
  input: (data: string) => void = () => {}
  resized: (size: { cols: number; rows: number }) => void = () => {}
  titled: (title: string) => void = () => {}
  subscription = { dispose: vi.fn() }
  onData = vi.fn((listener: typeof this.input) => { this.input = listener; return this.subscription })
  onResize = vi.fn((listener: typeof this.resized) => { this.resized = listener; return this.subscription })
  onTitleChange = vi.fn((listener: typeof this.titled) => { this.titled = listener; return this.subscription })
  open = vi.fn((element: HTMLElement) => {
    this.element = element
    const textarea = document.createElement("textarea")
    element.appendChild(textarea)
    this.textarea = textarea
  })
  refresh = vi.fn()
  write = vi.fn()
  paste = vi.fn((text: string) => { this.input(text) })
  focus = vi.fn(() => { this.textarea?.focus() })
  reset = vi.fn()
  dispose = vi.fn()
  loadAddon = vi.fn()
  attachCustomKeyEventHandler = vi.fn()
  constructor(options: Record<string, unknown>) {
    this.options = options
    terminals.push(this)
  }
}

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }))
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit = vi.fn()
    constructor() {
      fits.push(this)
    }
  },
}))
vi.mock("@xterm/addon-ligatures", () => ({
  LigaturesAddon: class {
    dispose = vi.fn()
    constructor() { ligatureAddons.push(this) }
  },
}))
vi.mock("@xterm/addon-webgl", () => ({
  WebglAddon: class {
    constructor() { return webglFactory() }
  },
}))
vi.mock("@xterm/addon-image", () => ({
  ImageAddon: class {
    constructor(options: Record<string, unknown> = {}) { return new FakeImageAddon(options) }
  },
}))

const { default: TerminalSurface } = await import("./TerminalSurface.vue")

test("opens a read-only xterm.js terminal that fits its container", () => {
  const wrapper = mount(TerminalSurface, { props: { banner: "first\nsecond" } })
  const [terminal] = terminals
  const [fit] = fits
  const [webgl] = webglAddons
  const [image] = imageAddons

  // Input stays disabled until a session transport exists.
  expect(terminal!.options.disableStdin).toBe(true)
  terminal!.input("pasted command\r")
  expect(wrapper.emitted("input")).toBeUndefined()
  expect(terminal!.loadAddon).toHaveBeenCalledWith(fit)
  expect(terminal!.open).toHaveBeenCalledWith(wrapper.get("[data-terminal-container]").element)
  expect(terminal!.loadAddon).toHaveBeenCalledWith(webgl)
  expect(terminal!.loadAddon).toHaveBeenCalledWith(image)
  expect(image!.options).toEqual({
    enableSizeReports: true,
    pixelLimit: 16_777_216,
    storageLimit: 64,
  })
  expect(webgl!.onContextLoss).toHaveBeenCalledOnce()
  expect(fit!.fit).toHaveBeenCalled()
  expect(terminal!.write).toHaveBeenNthCalledWith(1, "\x1b[?25l")
  // xterm.js needs carriage returns to start the next line at column zero.
  expect(terminal!.write).toHaveBeenNthCalledWith(2, "first\r\nsecond")
  expect(wrapper.emitted("ready")).toEqual([[{ cols: 100, rows: 30 }]])

  wrapper.unmount()
  expect(image!.dispose).toHaveBeenCalledOnce()
  expect(webgl!.dispose).toHaveBeenCalledOnce()
  expect(webgl!.loseContext).toHaveBeenCalledOnce()
  expect(webgl!._renderer._gl.getExtension).toHaveBeenCalledWith("WEBGL_lose_context")
  expect(terminal!.dispose).toHaveBeenCalledOnce()
})

test.each(["layout", "renderer", "ready"])("deferred opening can stop at %s without creating late attachments", async phase => {
  const layout = deferred<void>(), renderer = deferred<void>()
  const schedule = vi.spyOn(scheduling, "yieldToMain").mockReturnValueOnce(layout.promise).mockReturnValueOnce(renderer.promise)
  const before = webglAddons.length
  const wrapper = mount(TerminalSurface, { props: { deferOpen: true } })
  const terminal = terminals.at(-1)!
  try {
    expect(terminal.open).not.toHaveBeenCalled()
    if (phase === "layout") wrapper.unmount()
    layout.resolve()
    await nextTick()
    expect(terminal.open).toHaveBeenCalledTimes(phase === "layout" ? 0 : 1)
    expect(webglAddons).toHaveLength(before)
    expect(wrapper.emitted("ready")).toBeUndefined()
    if (phase === "renderer") wrapper.unmount()
    renderer.resolve()
    await nextTick()
    expect(webglAddons).toHaveLength(phase === "ready" ? before + 1 : before)
    expect(wrapper.emitted("ready")?.length ?? 0).toBe(phase === "ready" ? 1 : 0)
  } finally {
    if (wrapper.exists()) wrapper.unmount()
    schedule.mockRestore()
  }
})

test("keeps the default renderer when WebGL fails to attach", () => {
  const initialWebgl = webglAddons.length
  const initialImages = imageAddons.length
  webglFactory = () => { throw new Error("WebGL2 unavailable") }
  const wrapper = mount(TerminalSurface, { props: { banner: "fallback" } })
  const terminal = terminals.at(-1)!
  const fit = fits.at(-1)!
  const image = imageAddons.at(-1)!
  expect(webglAddons).toHaveLength(initialWebgl)
  expect(imageAddons).toHaveLength(initialImages + 1)
  expect(terminal.open).toHaveBeenCalledWith(wrapper.get("[data-terminal-container]").element)
  expect(terminal.loadAddon).toHaveBeenCalledWith(fit)
  expect(terminal.loadAddon).toHaveBeenCalledWith(image)
  expect(terminal.write).toHaveBeenCalledWith("fallback")
  expect(wrapper.emitted("ready")).toEqual([[{ cols: 100, rows: 30 }]])
  wrapper.unmount()
  expect(image.dispose).toHaveBeenCalledOnce()
})

test("releases the WebGL context when loadAddon fails after constructing the addon", () => {
  webglFactory = () => {
    const addon = new FakeWebglAddon()
    const terminal = terminals.at(-1)!
    const loadAddon = terminal.loadAddon
    terminal.loadAddon = vi.fn((loaded) => {
      if (loaded === addon) throw new Error("activate failed")
      return loadAddon(loaded)
    })
    return addon
  }
  const wrapper = mount(TerminalSurface, { props: { banner: "partial" } })
  const addon = webglAddons.at(-1)!
  expect(addon.dispose).toHaveBeenCalledOnce()
  expect(addon.loseContext).toHaveBeenCalledOnce()
  expect(wrapper.emitted("ready")).toEqual([[{ cols: 100, rows: 30 }]])
  wrapper.unmount()
})

test("disposes the WebGL addon on context loss so the canvas renderer remains", () => {
  const wrapper = mount(TerminalSurface)
  const terminal = terminals.at(-1)!
  const webgl = webglAddons.at(-1)!
  expect(terminal.loadAddon).toHaveBeenCalledWith(webgl)
  webgl.lost()
  expect(webgl.dispose).toHaveBeenCalledOnce()
  expect(webgl.loseContext).toHaveBeenCalledOnce()
  wrapper.unmount()
  // Unmount must not release the already-dropped context a second time.
  expect(webgl.dispose).toHaveBeenCalledOnce()
  expect(webgl.loseContext).toHaveBeenCalledOnce()
})

test("releases each remounted surface's WebGL context so tab switches do not accumulate GPU slots", () => {
  const first = mount(TerminalSurface)
  const firstWebgl = webglAddons.at(-1)!
  const firstImage = imageAddons.at(-1)!
  first.unmount()
  expect(firstWebgl.dispose).toHaveBeenCalledOnce()
  expect(firstWebgl.loseContext).toHaveBeenCalledOnce()
  expect(firstImage.dispose).toHaveBeenCalledOnce()

  const second = mount(TerminalSurface)
  const secondWebgl = webglAddons.at(-1)!
  const secondImage = imageAddons.at(-1)!
  expect(secondWebgl).not.toBe(firstWebgl)
  expect(secondImage).not.toBe(firstImage)
  second.unmount()
  expect(secondWebgl.dispose).toHaveBeenCalledOnce()
  expect(secondWebgl.loseContext).toHaveBeenCalledOnce()
  expect(secondImage.dispose).toHaveBeenCalledOnce()
  expect(firstWebgl.loseContext).toHaveBeenCalledOnce()
  expect(firstImage.dispose).toHaveBeenCalledOnce()
})

test("loads the image addon after WebGL and disposes it on unmount", () => {
  const wrapper = mount(TerminalSurface)
  const terminal = terminals.at(-1)!
  const webgl = webglAddons.at(-1)!
  const image = imageAddons.at(-1)!
  const loaded = terminal.loadAddon.mock.calls.map(([addon]) => addon)
  expect(loaded.indexOf(webgl)).toBeGreaterThan(-1)
  expect(loaded.indexOf(image)).toBeGreaterThan(loaded.indexOf(webgl))
  expect(image.options.enableSizeReports).toBe(true)
  wrapper.unmount()
  expect(image.dispose).toHaveBeenCalledOnce()
})

test("forwards terminal input and size changes and enables input only when attached", async () => {
  const wrapper = mount(TerminalSurface)
  const terminal = terminals.at(-1)!
  expect(terminal.write).not.toHaveBeenCalled()
  await wrapper.setProps({ interactive: true })
  expect(terminal.options.disableStdin).toBe(false)
  expect(terminal.focus).toHaveBeenCalledOnce()
  terminal.input("\u0003")
  terminal.resized({ cols: 120, rows: 40 })
  terminal.titled("node server.js")
  expect(wrapper.emitted("title")).toEqual([["node server.js"]])
  expect(wrapper.emitted("input")).toEqual([["\u0003"]])
  expect(wrapper.emitted("resize")).toEqual([[{ cols: 120, rows: 40 }]])
  await wrapper.setProps({ interactive: false })
  expect(terminal.options.disableStdin).toBe(true)
  wrapper.unmount()
  expect(terminal.subscription.dispose).toHaveBeenCalledTimes(3)
})

test("applies the terminal font fallback list to existing terminals and refits their cells", async () => {
  const appearance = useAppearanceStore()
  const defaultFont = appearance.terminalFont
  const customFont = '"JetBrains Mono", "Noto Sans Mono CJK SC", monospace'
  appearance.settings.terminalFont = customFont
  appearance.settings.terminalLigatures = true
  const initialAddons = ligatureAddons.length
  const wrapper = mount(TerminalSurface)
  const terminal = terminals.at(-1)!
  const fit = fits.at(-1)!
  expect(terminal.options.fontFamily).toBe(customFont)
  expect(ligatureAddons).toHaveLength(initialAddons + 1)
  const firstAddon = ligatureAddons.at(-1)!
  fit.fit.mockClear()

  appearance.settings.terminalFont = '"Cascadia Code", Consolas, monospace'
  await nextTick()
  expect(terminal.options.fontFamily).toBe('"Cascadia Code", Consolas, monospace')
  expect(fit.fit).toHaveBeenCalledOnce()
  expect(terminal.open).toHaveBeenCalledOnce()
  expect(firstAddon.dispose).toHaveBeenCalledOnce()
  expect(ligatureAddons).toHaveLength(initialAddons + 2)
  expect(terminal.loadAddon).toHaveBeenLastCalledWith(ligatureAddons.at(-1))

  appearance.settings.terminalFont = ""
  await nextTick()
  expect(terminal.options.fontFamily).toBe(defaultFont)
  expect(fit.fit).toHaveBeenCalledTimes(2)
  expect(ligatureAddons).toHaveLength(initialAddons + 3)
  wrapper.unmount()
})

function withRulerBorder(colors: ReturnType<typeof resolveTerminalTheme>) {
  return { ...colors, overviewRulerBorder: `${colors.foreground}1c` }
}

test("updates saved terminal colors without recreating the terminal or clearing its output", async () => {
  const appearance = useAppearanceStore()
  const wrapper = mount(TerminalSurface, { props: { banner: "existing output" } })
  const terminal = terminals.at(-1)!
  const count = terminals.length
  const written = terminal.write.mock.calls.slice()
  expect(terminal.options.theme).toEqual(withRulerBorder(resolveTerminalTheme("deskfleet", {})))

  appearance.settings.terminalTheme = "solarized-light"
  await nextTick()
  expect(terminal.options.theme).toEqual(withRulerBorder(resolveTerminalTheme("solarized-light", {})))
  expect((wrapper.element as HTMLElement).style.backgroundColor).toBe("#fdf6e3")

  appearance.settings.terminalColors = { background: "#112233", red: "#ee5533" }
  await nextTick()
  expect(terminal.options.theme).toMatchObject({ background: "#112233", red: "#ee5533" })
  expect((wrapper.element as HTMLElement).style.backgroundColor).toBe("#112233")
  expect(terminals).toHaveLength(count)
  expect(terminal.open).toHaveBeenCalledOnce()
  expect(terminal.reset).not.toHaveBeenCalled()
  expect(terminal.write.mock.calls).toEqual(written)
  wrapper.unmount()
})

test("preview colors override saved preferences and update in place", async () => {
  const appearance = useAppearanceStore()
  const theme = resolveTerminalTheme("nord", { cursor: "#123456" })
  const wrapper = mount(TerminalSurface, { props: { theme } })
  const terminal = terminals.at(-1)!
  expect(terminal.options.theme).toEqual(withRulerBorder(theme))
  appearance.settings.terminalTheme = "dracula"
  await nextTick()
  expect(terminal.options.theme).toEqual(withRulerBorder(theme))
  await wrapper.setProps({ theme: resolveTerminalTheme("one-dark", {}) })
  expect(terminal.options.theme).toEqual(withRulerBorder(resolveTerminalTheme("one-dark", {})))
  await wrapper.setProps({ theme: undefined })
  expect(terminal.options.theme).toEqual(withRulerBorder(resolveTerminalTheme("dracula", {})))
  expect(terminal.open).toHaveBeenCalledOnce()
  wrapper.unmount()
})

test("enables and disables the official ligatures addon on existing session terminals", async () => {
  const appearance = useAppearanceStore()
  const initialAddons = ligatureAddons.length
  const wrapper = mount(TerminalSurface)
  const terminal = terminals.at(-1)!
  expect(terminal.options.allowProposedApi).toBe(true)
  expect(ligatureAddons).toHaveLength(initialAddons)
  expect(terminal.element!.style.fontFeatureSettings).toBe('"calt" off, "liga" off')
  terminal.refresh.mockClear()

  appearance.settings.terminalLigatures = true
  await nextTick()
  const addon = ligatureAddons.at(-1)!
  expect(ligatureAddons).toHaveLength(initialAddons + 1)
  expect(terminal.loadAddon).toHaveBeenLastCalledWith(addon)
  expect(terminal.refresh).toHaveBeenCalledWith(0, terminal.rows - 1)

  appearance.settings.terminalLigatures = false
  await nextTick()
  expect(addon.dispose).toHaveBeenCalledOnce()
  expect(terminal.element!.style.fontFeatureSettings).toBe('"calt" off, "liga" off')
  appearance.settings.terminalLigatures = true
  await nextTick()
  expect(ligatureAddons).toHaveLength(initialAddons + 2)
  expect(terminal.open).toHaveBeenCalledOnce()
  wrapper.unmount()
})

test("previews font and ligature drafts independently of saved terminal preferences", async () => {
  const appearance = useAppearanceStore()
  appearance.settings.terminalFont = '"Saved Font", monospace'
  appearance.settings.terminalLigatures = true
  const initialAddons = ligatureAddons.length
  const wrapper = mount(TerminalSurface, { props: { fontFamily: '"Draft Font", monospace', ligatures: false } })
  const terminal = terminals.at(-1)!
  expect(terminal.options.fontFamily).toBe('"Draft Font", monospace')
  expect(ligatureAddons).toHaveLength(initialAddons)
  await wrapper.setProps({ ligatures: true })
  expect(ligatureAddons).toHaveLength(initialAddons + 1)

  appearance.settings.terminalFont = "serif"
  appearance.settings.terminalLigatures = false
  await nextTick()
  expect(terminal.options.fontFamily).toBe('"Draft Font", monospace')
  expect(ligatureAddons.at(-1)!.dispose).not.toHaveBeenCalled()
  await wrapper.setProps({ fontFamily: undefined, ligatures: undefined })
  expect(terminal.options.fontFamily).toBe("serif")
  expect(ligatureAddons.at(-1)!.dispose).toHaveBeenCalledOnce()
  wrapper.unmount()
})

test("opens local search without sending its shortcut to the shell and keeps search focus when replay ends", async () => {
  const searchOpen = ref(false)
  const openSearch = vi.fn(() => { searchOpen.value = true })
  const reset = vi.fn()
  const transformInput = vi.fn((data: string) => data === "c" ? "\x03" : data)
  const wrapper = mount(TerminalSurface, {
    props: { tools: true },
    global: { stubs: { TerminalToolbar: defineComponent({
      setup(_props, { expose }) { expose({ openSearch, reset, searchOpen, transformInput }); return () => null },
    }) } },
  })
  const terminal = terminals.at(-1)!
  const handle = terminal.attachCustomKeyEventHandler.mock.calls[0]![0] as (event: KeyboardEvent) => boolean
  const ctrlF = new KeyboardEvent("keydown", { key: "f", ctrlKey: true, cancelable: true })
  expect(handle(ctrlF)).toBe(true)
  expect(ctrlF.defaultPrevented).toBe(false)
  expect(openSearch).not.toHaveBeenCalled()
  for (const init of [{ key: "f", metaKey: true }, { key: "F", ctrlKey: true, shiftKey: true }] as const) {
    const event = new KeyboardEvent("keydown", { ...init, cancelable: true })
    expect(handle(event)).toBe(false)
    expect(event.defaultPrevented).toBe(true)
  }
  expect(openSearch).toHaveBeenCalledTimes(2)
  expect(handle(new KeyboardEvent("keyup", { key: "f", metaKey: true }))).toBe(false)
  expect(openSearch).toHaveBeenCalledTimes(2)
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  expect(handle(new KeyboardEvent("keydown", { key: "c", ctrlKey: true }))).toBe(true)
  expect(copy).not.toHaveBeenCalled()
  terminal.selection = "selected text"
  const copyEvent = new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true })
  expect(handle(copyEvent)).toBe(false)
  expect(copyEvent.defaultPrevented).toBe(true)
  expect(copy).toHaveBeenCalledTimes(1)
  expect(copy).toHaveBeenCalledWith("selected text")
  expect(handle(new KeyboardEvent("keyup", { key: "c", ctrlKey: true }))).toBe(false)
  expect(copy).toHaveBeenCalledTimes(1)
  const shiftCopy = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, cancelable: true })
  expect(handle(shiftCopy)).toBe(false)
  expect(shiftCopy.defaultPrevented).toBe(true)
  expect(copy).toHaveBeenCalledTimes(2)
  copy.mockRestore()
  terminal.selection = ""
  expect(handle(new KeyboardEvent("keydown", { key: "f" }))).toBe(true)
  await wrapper.setProps({ interactive: true })
  terminal.input("c")
  expect(transformInput).toHaveBeenCalledWith("c")
  expect(wrapper.emitted("input")).toEqual([["\x03"]])
  wrapper.vm.focus()
  expect(terminal.focus).not.toHaveBeenCalled()
  searchOpen.value = false
  wrapper.vm.focus()
  expect(terminal.focus).toHaveBeenCalledOnce()
  wrapper.vm.reset()
  expect(terminal.reset).toHaveBeenCalledOnce()
  expect(reset).toHaveBeenCalledOnce()
  wrapper.unmount()
})

test.each([
  { platform: "iPad", userAgent: "Mobile Safari", touchPoints: 5 },
  { platform: "MacIntel", userAgent: "Safari", touchPoints: 5 },
  { platform: "iPhone", userAgent: "iPhone Safari", touchPoints: 5 },
  { platform: "Linux aarch64", userAgent: "Android Chrome", touchPoints: 5 },
  { platform: "Linux aarch64", userAgent: "Mozilla/5.0 (Phone; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 Mobile", touchPoints: 5 },
  { platform: "Linux aarch64", userAgent: "Mozilla/5.0 (Tablet; OpenHarmony 5.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1", touchPoints: 5 },
  { platform: "Linux x86_64", userAgent: "Desktop Chrome", touchPoints: 5 },
])("$platform / $userAgent forwards mobile hardware shortcuts exactly once and preserves composition", ({ platform, userAgent, touchPoints }) => {
  vi.spyOn(navigator, "platform", "get").mockReturnValue(platform)
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent)
  vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(touchPoints)
  // happy-dom aliases every Alt press to AltGraph; real WebViews distinguish
  // the layout modifier from ordinary Alt. The dedicated AltGr event is below.
  vi.spyOn(KeyboardEvent.prototype, "getModifierState").mockReturnValue(false)
  const wrapper = mount(TerminalSurface, { props: { interactive: true } })
  const terminal = terminals.at(-1)!
  terminal.modes.applicationCursorKeysMode = true
  const handle = terminal.attachCustomKeyEventHandler.mock.calls[0]![0] as (event: KeyboardEvent) => boolean
  for (const init of [
    { key: "c", code: "KeyC", keyCode: 13, ctrlKey: true },
    { key: "Process", code: "KeyD", keyCode: 229, ctrlKey: true },
    { key: "∫", code: "KeyB", altKey: true },
    { key: "Process", code: "BracketLeft", ctrlKey: true },
    { key: "UIKeyInputUpArrow" },
    { key: "ArrowRight", ctrlKey: true, shiftKey: true },
    { key: "Tab", shiftKey: true },
    { key: "F12", altKey: true },
    { key: "Process", code: "Digit1", keyCode: 229, altKey: true, shiftKey: true },
    { key: "Process", code: "Digit2", keyCode: 229, ctrlKey: true, shiftKey: true },
    { key: "ArrowDown", keyCode: 13, ctrlKey: true },
    { key: "Unidentified", code: "ArrowLeft", keyCode: 229 },
    { key: "z", keyCode: 0, ctrlKey: true },
    { key: "\x03", keyCode: 229, ctrlKey: true },
  ]) {
    const down = new KeyboardEvent("keydown", { ...init, cancelable: true })
    expect(handle(down), init.key).toBe(false)
    expect(down.defaultPrevented).toBe(true)
    handle(new KeyboardEvent("keypress", init))
    handle(new KeyboardEvent("keyup", init))
  }
  expect(handle(new KeyboardEvent("keydown", { key: "Process", code: "KeyC", ctrlKey: true, isComposing: true }))).toBe(true)
  for (const init of [
    { key: "a", code: "KeyA" },
    { key: "Process", code: "Digit1", shiftKey: true, keyCode: 229 },
    { key: "Dead", code: "Quote", altKey: true },
    { key: "Process", keyCode: 229, code: "Enter" },
    { key: "PageDown", keyCode: 34, shiftKey: true },
  ]) expect(handle(new KeyboardEvent("keydown", init))).toBe(true)

  const control = new KeyboardEvent("keydown", { key: "Control", keyCode: 13, ctrlKey: true, cancelable: true })
  expect(handle(control)).toBe(false)
  expect(control.defaultPrevented).toBe(true)
  for (const type of ["keydown", "keypress", "keyup"]) {
    const event = new KeyboardEvent(type, { key: "@", code: "KeyQ", ctrlKey: !platform.startsWith("Linux"), altKey: true, keyCode: 81, cancelable: true })
    Object.defineProperty(event, "getModifierState", { value: (key: string) => key === "AltGraph" })
    expect(handle(event)).toBe(false)
  }
  terminal.selection = "selected"
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  expect(handle(new KeyboardEvent("keydown", { key: "\x03", keyCode: 229, ctrlKey: true, cancelable: true }))).toBe(false)
  expect(copy).toHaveBeenCalledWith("selected")
  expect(wrapper.emitted("input")?.flat()).toEqual([
    "\x03", "\x04", "\x1bb", "\x1b", "\x1bOA", "\x1b[1;6C", "\x1b[Z", "\x1b[24;3~",
    "\x1b!", "\x00", "\x1b[1;5B", "\x1bOD", "\x1a", "\x03", "@",
  ])
  wrapper.unmount()
})

test("opens the plain-text selection overlay on touch long-press, cancels on drag, and restores focus on close", async () => {
  vi.useFakeTimers()
  try {
    const wrapper = mount(TerminalSurface, {
      props: { tools: true, interactive: true },
      global: {
        stubs: { TerminalToolbar: defineComponent({
          props: { textSelectOpen: Boolean },
          emits: ["toggleTextSelect"],
          setup(_props, { expose }) { expose({ openSearch: vi.fn(), reset: vi.fn(), searchOpen: ref(false) }); return () => null },
        }) },
      },
    })
    const terminal = terminals.at(-1)!
    const host = wrapper.get("[data-terminal-container]").element.parentElement!

    // Mouse press or touch drag should not trigger the selection overlay.
    host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", pointerId: 1, clientX: 20, clientY: 20 }))
    vi.advanceTimersByTime(500)
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(false)

    host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 2, clientX: 20, clientY: 20 }))
    host.dispatchEvent(new PointerEvent("pointermove", { pointerType: "touch", pointerId: 2, clientX: 40, clientY: 20 }))
    vi.advanceTimersByTime(500)
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(false)
    host.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 2 }))

    // Stationary touch long-press enters text selection mode, waits for the entry touch
    // to release before accepting native selection, and suppresses terminal refocus while open.
    host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 3, clientX: 20, clientY: 20 }))
    vi.advanceTimersByTime(450)
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(true)
    expect(wrapper.get("[data-terminal-overlay-text]").classes()).toContain("select-none")
    expect(wrapper.get("[data-terminal-overlay-text]").text()).toBe("terminal line")

    host.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 3 }))
    await nextTick()
    expect(wrapper.get("[data-terminal-overlay-text]").classes()).toContain("select-text")

    terminal.focus.mockClear()
    wrapper.vm.focus()
    expect(terminal.focus).not.toHaveBeenCalled()

    await wrapper.get("[data-terminal-overlay-close]").trigger("click")
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(false)
    expect(terminal.focus).toHaveBeenCalledOnce()

    wrapper.unmount()
  } finally {
    vi.useRealTimers()
  }
})

test("skips refocusing the terminal when closing the selection overlay on coarse-pointer touch devices", async () => {
  vi.useFakeTimers()
  const matchMedia = vi.spyOn(window, "matchMedia").mockImplementation((query: string) => ({
    matches: query === "(any-pointer: coarse)",
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }) as unknown as MediaQueryList)
  try {
    const wrapper = mount(TerminalSurface, {
      attachTo: document.body,
      props: { tools: true, writable: true, interactive: false },
      global: {
        stubs: { TerminalToolbar: defineComponent({
          props: { textSelectOpen: Boolean, writable: Boolean, interactive: Boolean },
          emits: ["toggleTextSelect"],
          setup(_props, { expose }) { expose({ openSearch: vi.fn(), reset: vi.fn(), searchOpen: ref(false) }); return () => null },
        }) },
      },
    })
    const terminal = terminals.at(-1)!
    expect(terminal.options.disableStdin).toBe(false)
    expect(terminal.options.cursorBlink).toBe(false)
    await wrapper.setProps({ interactive: true })
    expect(terminal.options.cursorBlink).toBe(true)
    expect(terminal.focus).not.toHaveBeenCalled()
    const host = wrapper.get("[data-terminal-container]").element.parentElement!

    host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 1, clientX: 20, clientY: 20 }))
    vi.advanceTimersByTime(450)
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(true)

    terminal.focus.mockClear()
    await wrapper.get("[data-terminal-overlay-close]").trigger("click")
    await nextTick()
    expect(wrapper.find("[data-terminal-text-overlay]").exists()).toBe(false)
    expect(terminal.focus).not.toHaveBeenCalled()

    // A stationary touch tap when the hidden textarea is already activeElement (soft keyboard closed)
    // blurs and refocuses the textarea synchronously inside the click gesture to wake the IME.
    terminal.textarea!.focus()
    expect(document.activeElement).toBe(terminal.textarea)
    const blurSpy = vi.spyOn(terminal.textarea!, "blur")
    terminal.focus.mockClear()
    host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 2, clientX: 24, clientY: 24 }))
    host.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 2, clientX: 24, clientY: 24 }))
    await host.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    expect(blurSpy).toHaveBeenCalledOnce()
    expect(terminal.focus).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(terminal.textarea)

    wrapper.unmount()
  } finally {
    matchMedia.mockRestore()
    vi.useRealTimers()
  }
})

test("refocuses the terminal when its tab becomes active unless search or text selection is open", async () => {
  const searchOpen = ref(false)
  const wrapper = mount(TerminalSurface, {
    props: { tools: true, interactive: true, active: false },
    global: { stubs: { TerminalToolbar: defineComponent({
      setup(_props, { expose }) { expose({ openSearch: vi.fn(), reset: vi.fn(), searchOpen }); return () => null },
    }) } },
  })
  const terminal = terminals.at(-1)!
  terminal.focus.mockClear()
  await wrapper.setProps({ active: true })
  await nextTick()
  expect(terminal.focus).toHaveBeenCalled()
  terminal.focus.mockClear()
  searchOpen.value = true
  await wrapper.setProps({ active: false })
  await wrapper.setProps({ active: true })
  await nextTick()
  expect(terminal.focus).not.toHaveBeenCalled()
  wrapper.unmount()
})

test("leaves macOS Ctrl+C as SIGINT when text is selected and copies with Ctrl+Shift+C", () => {
  const platformSpy = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel")
  const userAgentSpy = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
  const touchPointsSpy = vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0)
  const wrapper = mount(TerminalSurface, {
    props: { tools: true },
    global: { stubs: { TerminalToolbar: defineComponent({
      setup(_props, { expose }) { expose({ openSearch: vi.fn(), reset: vi.fn(), searchOpen: ref(false) }); return () => null },
    }) } },
  })
  const terminal = terminals.at(-1)!
  const handle = terminal.attachCustomKeyEventHandler.mock.calls[0]![0] as (event: KeyboardEvent) => boolean
  const copy = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  try {
    terminal.selection = "selected text"
    expect(handle(new KeyboardEvent("keydown", { key: "c", ctrlKey: true, cancelable: true }))).toBe(true)
    expect(copy).not.toHaveBeenCalled()
    const shiftCopy = new KeyboardEvent("keydown", { key: "C", ctrlKey: true, shiftKey: true, cancelable: true })
    expect(handle(shiftCopy)).toBe(false)
    expect(copy).toHaveBeenCalledWith("selected text")
  } finally {
    copy.mockRestore()
    platformSpy.mockRestore()
    userAgentSpy.mockRestore()
    touchPointsSpy.mockRestore()
    wrapper.unmount()
  }
})

test("lets native paste handle Ctrl+V on Windows and Ctrl+Shift+V on Windows/Linux without blocking ^V on macOS/Linux", () => {
  const platformSpy = vi.spyOn(navigator, "platform", "get")
  const userAgentSpy = vi.spyOn(navigator, "userAgent", "get")
  const touchPointsSpy = vi.spyOn(navigator, "maxTouchPoints", "get").mockReturnValue(0)
  const modifierStateSpy = vi.spyOn(KeyboardEvent.prototype, "getModifierState").mockReturnValue(false)
  const mountFor = (platform: string, userAgent: string) => {
    platformSpy.mockReturnValue(platform)
    userAgentSpy.mockReturnValue(userAgent)
    const wrapper = mount(TerminalSurface)
    const terminal = terminals.at(-1)!
    const handle = terminal.attachCustomKeyEventHandler.mock.calls[0]![0] as (event: KeyboardEvent) => boolean
    return { wrapper, handle }
  }

  try {
    const win = mountFor("Win32", "Mozilla/5.0 (Windows NT 10.0; Win64; x64)")
    for (const init of [
      { type: "keydown", key: "v", ctrlKey: true },
      { type: "keydown", key: "V", ctrlKey: true },
      { type: "keypress", key: "v", ctrlKey: true },
      { type: "keyup", key: "v", ctrlKey: true },
      { type: "keydown", key: "V", ctrlKey: true, shiftKey: true },
    ] as const) {
      const event = new KeyboardEvent(init.type, { ...init, cancelable: true })
      expect(win.handle(event)).toBe(false)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(win.handle(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, altKey: true }))).toBe(true)
    expect(win.handle(new KeyboardEvent("keydown", { key: "v", ctrlKey: true, metaKey: true }))).toBe(true)
    win.wrapper.unmount()

    const linux = mountFor("Linux x86_64", "Mozilla/5.0 (X11; Linux x86_64)")
    const linuxShiftPaste = new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true, cancelable: true })
    expect(linux.handle(linuxShiftPaste)).toBe(false)
    expect(linuxShiftPaste.defaultPrevented).toBe(false)
    expect(linux.handle(new KeyboardEvent("keydown", { key: "v", ctrlKey: true }))).toBe(true)
    linux.wrapper.unmount()

    const mac = mountFor("MacIntel", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)")
    expect(mac.handle(new KeyboardEvent("keydown", { key: "v", ctrlKey: true }))).toBe(true)
    expect(mac.handle(new KeyboardEvent("keydown", { key: "V", ctrlKey: true, shiftKey: true }))).toBe(true)
    expect(mac.handle(new KeyboardEvent("keydown", { key: "v", metaKey: true }))).toBe(true)
    mac.wrapper.unmount()

    // HarmonyOS PC ArkWeb still advertises OpenHarmony/ArkWeb, but keeps Windows paste.
    const harmonyPc = mountFor(
      "Win32",
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36 ArkWeb/4.1.6.1 OpenHarmony",
    )
    const harmonyPaste = new KeyboardEvent("keydown", { key: "v", ctrlKey: true, cancelable: true })
    expect(harmonyPc.handle(harmonyPaste)).toBe(false)
    expect(harmonyPaste.defaultPrevented).toBe(false)
    harmonyPc.wrapper.unmount()
  } finally {
    platformSpy.mockRestore()
    userAgentSpy.mockRestore()
    touchPointsSpy.mockRestore()
    modifierStateSpy.mockRestore()
  }
})

test("toggles Android WebView ASCII keyboard state as the terminal textarea gains and loses focus", async () => {
  const setActive = vi.fn<TerminalKeyboardApi["setActive"]>(async () => {})
  const container = createContainer()
  provide(container, terminalKeyboardApiKey, () => ({ ownsFocus: false, setActive }))
  await start(container)

  const wrapper = mount(TerminalSurface, {
    props: { interactive: true, writable: true },
    global: { provide: { [pluginContainerInjectionKey as symbol]: container } },
    attachTo: document.body,
  })
  const terminal = terminals.at(-1)!
  expect(terminal.textarea?.lang).toBe("en")
  expect(terminal.textarea?.readOnly).toBe(false)

  terminal.textarea!.focus()
  expect(setActive).toHaveBeenLastCalledWith(true)

  terminal.textarea!.blur()
  expect(setActive).toHaveBeenLastCalledWith(false)

  terminal.textarea!.focus()
  expect(setActive).toHaveBeenCalledTimes(3)
  await wrapper.setProps({ writable: false })
  expect(setActive).toHaveBeenLastCalledWith(false)

  wrapper.unmount()
})

test("delegates focus and routes native text, paste, shortcuts, and keypad modifiers on iOS", async () => {
  const setActive = vi.fn<TerminalKeyboardApi["setActive"]>(async () => {})
  let emitNative: ((event: TerminalKeyboardInputEvent) => void) | undefined
  const unsubscribe = vi.fn()
  const container = createContainer()
  provide(container, terminalKeyboardApiKey, () => ({
    ownsFocus: true,
    setActive,
    onInput: listener => {
      emitNative = listener
      return unsubscribe
    },
  }))
  await start(container)

  const searchOpen = ref(false)
  const openSearch = vi.fn(() => { searchOpen.value = true })
  let ctrlArmed = false
  const wrapper = mount(TerminalSurface, {
    props: { interactive: true, writable: true, tools: true },
    global: {
      provide: { [pluginContainerInjectionKey as symbol]: container },
      stubs: {
        TerminalToolbar: defineComponent({
          props: { textSelectOpen: Boolean, writable: Boolean, interactive: Boolean },
          emits: ["toggleTextSelect"],
          setup(_props, { expose }) {
            expose({
              openSearch,
              reset: vi.fn(),
              searchOpen,
              transformInput: (data: string) => {
                if (ctrlArmed && data === "d") {
                  ctrlArmed = false
                  return "\x04"
                }
                return data
              },
            })
            return () => null
          },
        }),
      },
    },
    attachTo: document.body,
  })
  const terminal = terminals.at(-1)!
  const textarea = terminal.textarea!
  expect(textarea.lang).toBe("en")
  expect(textarea.readOnly).toBe(true)
  expect(textarea.inputMode).toBe("none")

  const focusEvents: string[] = []
  textarea.addEventListener("focus", () => focusEvents.push("focus"))
  textarea.addEventListener("blur", () => focusEvents.push("blur"))

  const host = wrapper.get("[data-terminal-container]").element.parentElement as HTMLElement
  host.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch", pointerId: 1, clientX: 16, clientY: 16 }))
  host.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", pointerId: 1, clientX: 16, clientY: 16 }))
  await host.dispatchEvent(new MouseEvent("click", { bubbles: true }))
  expect(setActive).toHaveBeenLastCalledWith(true)
  expect(focusEvents).toEqual(["focus"])
  expect(document.activeElement).not.toBe(textarea)

  // Native text, Enter, Backspace, Ctrl+C, Alt+ArrowLeft, and paste route into terminal input.
  emitNative?.({ kind: "text", text: "ls" })
  emitNative?.({ kind: "key", key: "Enter" })
  emitNative?.({ kind: "key", key: "Backspace" })
  emitNative?.({ kind: "key", key: "c", ctrl: true })
  emitNative?.({ kind: "key", key: "ArrowLeft", alt: true })
  emitNative?.({ kind: "paste", text: "pasted" })
  expect(terminal.paste).toHaveBeenCalledWith("pasted")
  expect(wrapper.emitted("input")?.map(args => args[0])).toEqual(["ls", "\r", "\x7f", "\x03", "\x1bb", "pasted"])

  // Armed toolbar modifiers transform incoming native ASCII characters.
  ctrlArmed = true
  emitNative?.({ kind: "text", text: "d" })
  expect(wrapper.emitted("input")?.at(-1)).toEqual(["\x04"])

  // Native blur updates synthetic focus state without echoing setActive(false) back to native.
  const callsBeforeBlur = setActive.mock.calls.length
  emitNative?.({ kind: "blur" })
  expect(focusEvents).toEqual(["focus", "blur"])
  expect(setActive).toHaveBeenCalledTimes(callsBeforeBlur)

  // Re-focusing via terminal.focus() (as child toolbar/keypad controls do) activates the native keyboard,
  // and focusing another DOM input (such as keypad paste fallback or search) deactivates it.
  terminal.focus()
  expect(setActive).toHaveBeenLastCalledWith(true)
  const fallbackInput = document.createElement("input")
  document.body.appendChild(fallbackInput)
  try {
    fallbackInput.focus()
    expect(setActive).toHaveBeenLastCalledWith(false)
  } finally {
    fallbackInput.remove()
  }

  // Re-focusing and opening search deactivates the native keyboard.
  wrapper.vm.focus()
  expect(setActive).toHaveBeenLastCalledWith(true)
  emitNative?.({ kind: "key", key: "f", meta: true })
  await nextTick()
  expect(openSearch).toHaveBeenCalledOnce()
  expect(setActive).toHaveBeenLastCalledWith(false)

  wrapper.unmount()
  expect(unsubscribe).toHaveBeenCalledOnce()
})
