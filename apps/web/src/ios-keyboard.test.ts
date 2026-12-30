/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest"
import { syncIosKeyboardInset, type IosKeyboardPlugin } from "./ios-keyboard.ts"

function createFakeKeyboard() {
  const listeners = new Map<string, ((info?: { keyboardHeight: number }) => void)[]>()
  const remove = vi.fn(async () => {})
  const plugin: IosKeyboardPlugin = {
    addListener: vi.fn(async (eventName: string, listener: (info?: { keyboardHeight: number }) => void) => {
      const list = listeners.get(eventName) ?? []
      list.push(listener)
      listeners.set(eventName, list)
      return { remove }
    }) as IosKeyboardPlugin["addListener"],
  }
  const emit = (eventName: string, info?: { keyboardHeight: number }) => {
    for (const listener of listeners.get(eventName) ?? []) listener(info)
  }
  return { plugin, emit, remove }
}

function createFakeRoot() {
  const props = new Map<string, string>()
  const dataset: Record<string, string | undefined> = {}
  return {
    dataset,
    style: {
      setProperty: (name: string, value: string) => { props.set(name, value) },
      removeProperty: (name: string) => { props.delete(name); return "" },
      getPropertyValue: (name: string) => props.get(name) ?? "",
    },
  } as unknown as HTMLElement
}

describe("syncIosKeyboardInset", () => {
  it("animates and updates keyboard inset on willShow/didShow and willHide/didHide", () => {
    const { plugin, emit } = createFakeKeyboard()
    const root = createFakeRoot()
    const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight")
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: Object.assign(new EventTarget(), { height: 844, scale: 1, offsetTop: 0 }),
    })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
    const stop = syncIosKeyboardInset(plugin, root)

    emit("keyboardWillShow", { keyboardHeight: 345.4 })
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("345px")
    expect(root.style.getPropertyValue("--app-viewport-height")).toBe("499px")
    expect(root.dataset.keyboardOpen).toBe("true")
    expect(root.dataset.keyboardAnimating).toBe("true")

    emit("keyboardDidShow", { keyboardHeight: 345 })
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("345px")
    expect(root.dataset.keyboardOpen).toBe("true")
    expect(root.dataset.keyboardAnimating).toBeUndefined()

    emit("keyboardWillHide")
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("0px")
    expect(root.style.getPropertyValue("--app-viewport-height")).toBe("844px")
    expect(root.dataset.keyboardOpen).toBeUndefined()
    expect(root.dataset.keyboardAnimating).toBe("true")

    emit("keyboardDidHide")
    expect(root.dataset.keyboardAnimating).toBeUndefined()

    stop()
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("")
    if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport)
    else Reflect.deleteProperty(window, "visualViewport")
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight)
    else Reflect.deleteProperty(window, "innerHeight")
  })

  it("does not overwrite --app-viewport-height when visualViewport already shrunk", () => {
    const { plugin, emit } = createFakeKeyboard()
    const root = createFakeRoot()
    const originalViewport = Object.getOwnPropertyDescriptor(window, "visualViewport")
    const originalInnerHeight = Object.getOwnPropertyDescriptor(window, "innerHeight")
    Object.defineProperty(window, "visualViewport", {
      configurable: true,
      value: Object.assign(new EventTarget(), { height: 499, scale: 1, offsetTop: 0 }),
    })
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 })
    const stop = syncIosKeyboardInset(plugin, root)

    emit("keyboardWillShow", { keyboardHeight: 345 })
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("345px")
    expect(root.style.getPropertyValue("--app-viewport-height")).toBe("")

    stop()
    if (originalViewport) Object.defineProperty(window, "visualViewport", originalViewport)
    else Reflect.deleteProperty(window, "visualViewport")
    if (originalInnerHeight) Object.defineProperty(window, "innerHeight", originalInnerHeight)
    else Reflect.deleteProperty(window, "innerHeight")
  })

  it("keeps inset at 0 without animating when iPad QuickType bar reports height 0", () => {
    const { plugin, emit } = createFakeKeyboard()
    const root = createFakeRoot()
    const stop = syncIosKeyboardInset(plugin, root)

    emit("keyboardWillShow", { keyboardHeight: 0 })
    expect(root.style.getPropertyValue("--app-keyboard-inset")).toBe("0px")
    expect(root.dataset.keyboardOpen).toBeUndefined()
    expect(root.dataset.keyboardAnimating).toBeUndefined()

    stop()
  })
})
