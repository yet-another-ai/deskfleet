import { mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import DesktopMobileControls from "./DesktopMobileControls.vue"
import { sendDesktopText } from "./mobile-keyboard.ts"

const cleanups: (() => void)[] = []
afterEach(() => cleanups.splice(0).forEach(cleanup => cleanup()))
function fixture(extraProps: Record<string, unknown> = {}) {
  const stage = document.createElement("div")
  document.body.append(stage)
  const send = vi.fn(() => true)
  const wrapper = mount(DesktopMobileControls, { props: { modelValue: "absolute", enabled: true, stage, platform: "darwin", send, ...extraProps }, global: { plugins: [i18n] }, attachTo: stage })
  cleanups.push(() => { wrapper.unmount(); stage.remove() })
  const editor = () => stage.querySelector("textarea")!
  return { stage, wrapper, send, editor }
}
test("opens the system keyboard in the click gesture and commits IME text exactly once", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())
  f.editor().dispatchEvent(new CompositionEvent("compositionstart"))
  f.editor().value = "\u200b你好"
  f.editor().dispatchEvent(new InputEvent("input", { isComposing: true }))
  expect(f.send).not.toHaveBeenCalled()
  f.editor().dispatchEvent(new CompositionEvent("compositionend"))
  f.editor().dispatchEvent(new InputEvent("input", { data: "你好" }))
  expect(f.send.mock.calls).toEqual([
    [{ type: "releaseAll" }], [{ type: "clipboard", text: "你好" }],
    [{ type: "key", code: "MetaLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyV", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyV", pressed: false, repeat: false }],
    [{ type: "key", code: "MetaLeft", pressed: false, repeat: false }],
  ])
})

test("Hacker Keyboard sends one-shot chords and closes when control pauses", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-hacker-keyboard]").trigger("click")
  // The panel is teleported into the fullscreen stage.
  const press = (label: string) => [...f.stage.querySelectorAll("button")].find(node => node.textContent?.trim() === label)!.click()
  press("Ctrl")
  await f.wrapper.vm.$nextTick()
  press("C")
  expect(f.send.mock.calls).toEqual([
    [{ type: "key", code: "ControlLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyC", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyC", pressed: false, repeat: false }],
    [{ type: "key", code: "ControlLeft", pressed: false, repeat: false }],
  ])
  await f.wrapper.setProps({ enabled: false })
  expect(f.stage.querySelector("[data-desktop-key-panel]")).toBeNull()
  expect(f.editor().disabled).toBe(true)
})

test("empty/oversized text and failed clipboard delivery do not trigger paste", () => {
  const send = vi.fn(() => true)
  sendDesktopText(send, "\0", "linux")
  sendDesktopText(send, "好".repeat(11_000), "linux")
  expect(send).not.toHaveBeenCalled()
  send.mockReturnValueOnce(true).mockReturnValueOnce(false)
  sendDesktopText(send, "hello", "linux")
  expect(send).toHaveBeenCalledTimes(2)
})

test("terminal text uses Ctrl+Shift+V and releases both modifiers", () => {
  const send = vi.fn(() => true)
  sendDesktopText(send, "你好", "linux", true)
  expect(send.mock.calls).toEqual([
    [{ type: "releaseAll" }], [{ type: "clipboard", text: "你好" }],
    [{ type: "key", code: "ControlLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyV", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyV", pressed: false, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: false, repeat: false }],
    [{ type: "key", code: "ControlLeft", pressed: false, repeat: false }],
  ])
})

test("auto-opens floating input bar on remote focus, marks password fields, and auto-closes on blur", async () => {
  const f = fixture()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  await f.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: true } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
  expect(f.stage.querySelector("[data-desktop-input-secure]")).not.toBeNull()
  expect(document.activeElement).toBe(f.editor())

  await f.wrapper.setProps({ textInputFocus: { id: 2, focused: false, secure: false } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()
  expect(document.activeElement).not.toBe(f.editor())
})

test("secure password input sends layout-independent text without touching clipboard and degrades on legacy hosts", async () => {
  const f = fixture()
  await f.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: true } })
  f.editor().value = "\u200baB1!@-/密码"
  f.editor().dispatchEvent(new InputEvent("input", { data: "aB1!@-/密码" }))
  expect(f.send.mock.calls).toEqual([
    [{ type: "releaseAll" }],
    [{ type: "text", text: "aB1!@-/密码" }],
  ])

  // Legacy 0.33/0.34 JSON hosts reject direct text; fall back to ASCII physical keys without clipboard.
  f.send.mockClear()
  const legacySend = vi.fn((message: { type: string }) => message.type !== "text")
  sendDesktopText(legacySend, "aB1!", "darwin", false, true)
  expect(legacySend.mock.calls).toEqual([
    [{ type: "releaseAll" }],
    [{ type: "text", text: "aB1!" }],
    [{ type: "key", code: "KeyA", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyA", pressed: false, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyB", pressed: true, repeat: false }],
    [{ type: "key", code: "KeyB", pressed: false, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: false, repeat: false }],
    [{ type: "key", code: "Digit1", pressed: true, repeat: false }],
    [{ type: "key", code: "Digit1", pressed: false, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: true, repeat: false }],
    [{ type: "key", code: "Digit1", pressed: true, repeat: false }],
    [{ type: "key", code: "Digit1", pressed: false, repeat: false }],
    [{ type: "key", code: "ShiftLeft", pressed: false, repeat: false }],
  ])
})

test("dismissing the input bar sticks for passive polls, but re-clicking the focused input or re-focusing re-opens it", async () => {
  const f = fixture()
  await f.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: false } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()

  f.stage.querySelector<HTMLButtonElement>("[data-desktop-input-close]")!.click()
  await f.wrapper.vm.$nextTick()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  await f.wrapper.setProps({ textInputFocus: { id: 2, focused: true, secure: false } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  await f.wrapper.setProps({ textInputFocus: { id: 3, focused: true, secure: false, activated: true } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()

  f.stage.querySelector<HTMLButtonElement>("[data-desktop-input-close]")!.click()
  await f.wrapper.vm.$nextTick()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  await f.wrapper.setProps({ textInputFocus: { id: 4, focused: false, secure: false } })
  await f.wrapper.setProps({ textInputFocus: { id: 5, focused: true, secure: false } })
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
})

test("skips auto-open when autoKeyboard is disabled or hardware keyboard input was detected", async () => {
  const disabled = fixture({ autoKeyboard: false })
  await disabled.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: false } })
  expect(disabled.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  const hardware = fixture()
  hardware.stage.dispatchEvent(new KeyboardEvent("keydown", { code: "KeyA", key: "a", bubbles: true }))
  await hardware.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: false } })
  expect(hardware.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  // Manual toggle still works and is not auto-closed when remote focus blurs.
  await hardware.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(hardware.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
  await hardware.wrapper.setProps({ textInputFocus: { id: 2, focused: false, secure: false } })
  expect(hardware.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
})

test("window blur closes the IME but keeps remote secure focus for the next keyboard open", async () => {
  const f = fixture()
  await f.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: true } })
  expect(f.stage.querySelector("[data-desktop-input-secure]")).not.toBeNull()

  window.dispatchEvent(new Event("blur"))
  await f.wrapper.vm.$nextTick()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()

  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
  expect(f.stage.querySelector("[data-desktop-input-secure]")).not.toBeNull()
  f.editor().value = "\u200bsecret"
  f.editor().dispatchEvent(new InputEvent("input", { data: "secret" }))
  expect(f.send.mock.calls).toEqual([
    [{ type: "releaseAll" }],
    [{ type: "text", text: "secret" }],
  ])
})

test("local chrome blur keeps the input bar open instead of treating it as a keyboard dismiss", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())

  const pointerMode = f.wrapper.get("[data-desktop-pointer-mode]")
  const event = new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
  pointerMode.element.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(true)

  ;(pointerMode.element as HTMLButtonElement).focus()
  await f.wrapper.vm.$nextTick()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
  expect(document.activeElement).toBe(f.editor())
})

test("stage pointer then body focus keeps the input bar open", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())

  // Toolbar/video taps hit the stage first; OS IME dismiss does not.
  document.body.tabIndex = -1
  f.stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }))
  document.body.focus()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).not.toBeNull()
  document.body.removeAttribute("tabindex")
})

test("focus outside the stage dismisses the input bar", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())

  const outside = document.createElement("button")
  document.body.append(outside)
  cleanups.push(() => outside.remove())
  outside.focus()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()
})

test("body focus without a stage pointer dismisses the input bar", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())

  // OS soft-keyboard dismissal lands on body without a preceding stage tap.
  document.body.tabIndex = -1
  document.body.focus()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()
  document.body.removeAttribute("tabindex")
})

test("stale stage pointer does not keep the input bar after the gesture turn", async () => {
  const f = fixture()
  await f.wrapper.get("[data-desktop-system-keyboard]").trigger("click")
  expect(document.activeElement).toBe(f.editor())

  // Toolbar preventDefault taps set the flag without blurring; it must expire.
  f.stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }))
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  document.body.tabIndex = -1
  document.body.focus()
  await Promise.resolve()
  await Promise.resolve()
  expect(f.stage.querySelector("[data-desktop-input-bar]")).toBeNull()
  document.body.removeAttribute("tabindex")
})

test("Hacker Keyboard sits above the soft keyboard using the visual viewport inset", async () => {
  const viewport = Object.assign(new EventTarget(), { height: 400, scale: 1, offsetTop: 0 })
  const original = Object.getOwnPropertyDescriptor(window, "visualViewport")
  Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport })
  try {
    const f = fixture()
    vi.spyOn(f.stage, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 390, height: 700, right: 390, bottom: 700, x: 0, y: 0, toJSON: () => ({}) })
    await f.wrapper.get("[data-desktop-hacker-keyboard]").trigger("click")
    viewport.dispatchEvent(new Event("resize"))
    await f.wrapper.vm.$nextTick()
    const panel = f.stage.querySelector<HTMLElement>("[data-desktop-key-panel]")
    expect(panel?.style.bottom).toBe("calc(300px + max(0.75rem, env(safe-area-inset-bottom, 0px)))")
  } finally {
    if (original) Object.defineProperty(window, "visualViewport", original)
    else Reflect.deleteProperty(window, "visualViewport")
  }
})

test("visible mobile input bar enables text selection callout for paste and restores caret after sentinel", async () => {
  const f = fixture()
  await f.wrapper.setProps({ textInputFocus: { id: 1, focused: true, secure: false } })
  const editor = f.editor()
  expect(editor.classList.contains("select-text")).toBe(true)
  expect(editor.classList.contains("[-webkit-touch-callout:default]")).toBe(true)

  editor.value = "pasted text\u200b"
  editor.dispatchEvent(new InputEvent("input", { inputType: "insertFromPaste", data: "pasted text" }))
  expect(f.send).toHaveBeenCalledWith({ type: "clipboard", text: "pasted text" })
  expect(editor.value).toBe("\u200b")
  expect(editor.selectionStart).toBe(1)
  expect(editor.selectionEnd).toBe(1)
})
