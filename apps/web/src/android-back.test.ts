/** @vitest-environment happy-dom */
import { describe, expect, it, vi } from "vitest"
import { handleAndroidBack, topAndroidBackTarget } from "./android-back.ts"

function routerStub(path = "/sessions/1") {
  return {
    back: vi.fn(),
    replace: vi.fn(async () => undefined),
    currentRoute: { value: { path } },
  }
}

describe("topAndroidBackTarget", () => {
  it("prefers an open native dialog over dismissable layers", () => {
    const root = document.createElement("div")
    root.innerHTML = `
      <div data-dismissable-layer data-state="open"></div>
      <dialog open></dialog>
    `
    expect(topAndroidBackTarget(root)?.tagName).toBe("DIALOG")
  })

  it("skips inert and closed dismissable layers", () => {
    const root = document.createElement("div")
    root.innerHTML = `
      <div data-dismissable-layer data-state="closed"></div>
      <div data-dismissable-layer data-state="open" inert></div>
      <div id="menu" data-dismissable-layer data-state="open"></div>
    `
    expect(topAndroidBackTarget(root)?.id).toBe("menu")
  })

  it("targets mobile windows for overview or a non-default tab", () => {
    const root = document.createElement("div")
    root.innerHTML = `<div data-mobile-windows data-mobile-default-view="chat" data-mobile-active-view="changes"><div data-view-overview></div></div>`
    expect(topAndroidBackTarget(root)?.hasAttribute("data-mobile-windows")).toBe(true)

    root.innerHTML = `<div data-mobile-windows data-mobile-default-view="chat" data-mobile-active-view="changes"></div>`
    expect(topAndroidBackTarget(root)?.getAttribute("data-mobile-active-view")).toBe("changes")

    root.innerHTML = `<div data-mobile-windows data-mobile-default-view="chat" data-mobile-active-view="chat"></div>`
    expect(topAndroidBackTarget(root)).toBeNull()
  })
})

describe("handleAndroidBack", () => {
  it("cancels only the open native dialog", () => {
    const root = document.createElement("div")
    const dialog = document.createElement("dialog")
    dialog.setAttribute("open", "")
    const cancel = vi.fn()
    dialog.addEventListener("cancel", cancel)
    root.append(dialog)
    const router = routerStub()
    handleAndroidBack({ canGoBack: true, router, minimizeApp: vi.fn(), root, location: { pathname: "/s" }, history: { state: { back: "/" }, back: vi.fn() } })
    expect(cancel).toHaveBeenCalledOnce()
    expect(router.back).not.toHaveBeenCalled()
  })

  it("dispatches Escape to the topmost dismissable layer without touching mobile windows", () => {
    const root = document.createElement("div")
    root.innerHTML = `
      <div data-mobile-windows data-mobile-default-view="chat" data-mobile-active-view="chat" data-view-overview></div>
      <div id="dialog" data-dismissable-layer data-state="open"></div>
    `
    const layer = root.querySelector("#dialog")!
    const mobile = root.querySelector("[data-mobile-windows]")!
    const layerEsc = vi.fn()
    const mobileEsc = vi.fn()
    layer.addEventListener("keydown", layerEsc)
    mobile.addEventListener("keydown", mobileEsc)
    handleAndroidBack({ canGoBack: true, router: routerStub(), minimizeApp: vi.fn(), root, location: { pathname: "/s" }, history: { state: {}, back: vi.fn() } })
    expect(layerEsc).toHaveBeenCalledOnce()
    expect(mobileEsc).not.toHaveBeenCalled()
  })

  it("falls back to router.back when no overlay remains", () => {
    const root = document.createElement("div")
    const router = routerStub()
    const historyBack = vi.fn()
    handleAndroidBack({
      canGoBack: true,
      router,
      minimizeApp: vi.fn(),
      root,
      location: { pathname: "/sessions/1" },
      history: { state: { back: "/" }, back: historyBack },
    })
    expect(router.back).toHaveBeenCalledOnce()
    expect(historyBack).not.toHaveBeenCalled()
  })
})
