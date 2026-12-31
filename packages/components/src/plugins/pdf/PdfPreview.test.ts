import { flushPromises, mount } from "@vue/test-utils"
import { createGenerator } from "unocss"
import { defineComponent, h, provide, ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import unoConfig from "../../../uno.config.ts"
import { i18n } from "../../i18n/index.ts"
import { registerPreviewActionsKey, type PreviewToolbarAction } from "../../services/preview.ts"
import PdfPreview from "./PdfPreview.vue"

const measuredWidth = ref(640)
const { getDocument } = vi.hoisted(() => ({ getDocument: vi.fn() }))
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ getDocument, GlobalWorkerOptions: {} }))
vi.mock("@vueuse/core", async importOriginal => {
  const actual = await importOriginal<typeof import("@vueuse/core")>()
  return { ...actual, useElementSize: () => ({ width: measuredWidth, height: ref(480) }) }
})

function page(text: string) {
  const renderTask = { promise: Promise.resolve(), cancel: vi.fn() }
  return {
    getViewport: ({ scale }: { scale: number }) => ({ width: scale * 320, height: scale * 240 }),
    render: vi.fn(() => renderTask),
    getTextContent: vi.fn().mockResolvedValue({ items: [{ str: text, hasEOL: true }] }),
    cleanup: vi.fn(),
  }
}

function documentWith(...pages: ReturnType<typeof page>[]) {
  const getPage = vi.fn(async (number: number) => pages[number - 1]!)
  return { numPages: pages.length, getPage }
}

function load<T>(promise: Promise<T>) {
  const task = { promise, destroy: vi.fn().mockResolvedValue(undefined) }
  getDocument.mockReturnValueOnce(task)
  return task
}

beforeEach(() => {
  getDocument.mockReset()
  measuredWidth.value = 640
})
afterEach(() => { vi.useRealTimers() })

test("renders one page at a time and retains the source bytes for download", async () => {
  const first = page("Opening page"), second = page("Closing page")
  const document = documentWith(first, second)
  const task = load(Promise.resolve(document))
  const data = Uint8Array.of(9, 1, 2, 8).subarray(1, 3)
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "blob:report", data, mode: "tab" }, global: { plugins: [i18n] } })
  await flushPromises()
  const bytes = getDocument.mock.calls[0]![0].data as Uint8Array
  expect(bytes).toEqual(data)
  expect(bytes.buffer).not.toBe(data.buffer)
  expect(first.render).toHaveBeenCalledOnce()
  expect(second.render).not.toHaveBeenCalled()
  expect(view.text()).toContain("Opening page")
  expect(view.get("[data-pdf-previous]").attributes("aria-disabled")).toBe("true")
  await view.get("[data-pdf-next]").trigger("click")
  await flushPromises()
  expect(second.render).toHaveBeenCalledOnce()
  expect(view.text()).toContain("Closing page")
  expect(view.text()).not.toContain("Opening page")
  expect(view.get("[data-pdf-next]").attributes("aria-disabled")).toBe("true")
  view.unmount()
  expect(task.destroy).toHaveBeenCalledOnce()
})

test("releases a pending load when the source changes and ignores its late error", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof documentWith>>()
  const old = load(pending.promise)
  const replacement = load(Promise.resolve(documentWith(page("Replacement page"))))
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "https://example.test/old.pdf", mode: "tab" }, global: { plugins: [i18n] } })
  await flushPromises()
  await view.setProps({ content: "https://example.test/replacement.pdf" })
  await flushPromises()
  expect(old.destroy).toHaveBeenCalledOnce()
  expect(getDocument).toHaveBeenLastCalledWith(expect.objectContaining({ url: "https://example.test/replacement.pdf" }))
  pending.reject(new Error("Old document failed"))
  await flushPromises()
  expect(view.find('[role="alert"]').exists()).toBe(false)
  expect(view.text()).toContain("Replacement page")
  view.unmount()
  expect(replacement.destroy).toHaveBeenCalledOnce()
})

test("cancels a pending page render when navigating and keeps the selected page visible", async () => {
  const pending = Promise.withResolvers<void>()
  const cancel = vi.fn()
  const first = page("Old page")
  first.render.mockReturnValueOnce({ promise: pending.promise, cancel })
  load(Promise.resolve(documentWith(first, page("Selected page"))))
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "blob:report", mode: "tab" }, global: { plugins: [i18n] } })
  await flushPromises()
  expect(first.render).toHaveBeenCalledOnce()
  await view.get("[data-pdf-next]").trigger("click")
  await flushPromises()
  expect(cancel).toHaveBeenCalledOnce()
  pending.reject(new Error("Render cancelled"))
  await flushPromises()
  expect(view.find('[role="alert"]').exists()).toBe(false)
  expect(view.text()).toContain("Selected page")
  expect(view.findAll("canvas")).toHaveLength(1)
  view.unmount()
})

test("retries the current document after a parser error", async () => {
  const invalid = Promise.withResolvers<ReturnType<typeof documentWith>>()
  const failed = load(invalid.promise)
  load(Promise.resolve(documentWith(page("Recovered page"))))
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "blob:report", mode: "inline" }, global: { plugins: [i18n] } })
  await flushPromises()
  invalid.reject(new Error("Invalid PDF"))
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe(i18n.global.t("files.pdfUnavailable"))
  await view.get("[data-pdf-retry]").trigger("click")
  await flushPromises()
  expect(failed.destroy).toHaveBeenCalledOnce()
  expect(view.find('[role="alert"]').exists()).toBe(false)
  expect(view.text()).toContain("Recovered page")
  view.unmount()
})

test("explains when a PDF requires a password and preserves dialog height basis while allowing flex shrink", async () => {
  const locked = Promise.withResolvers<ReturnType<typeof documentWith>>()
  load(locked.promise)
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "blob:locked", mode: "dialog" }, global: { plugins: [i18n] } })
  await flushPromises()
  const dialogClasses = view.get("[data-pdf-preview]").classes().join(" ")
  const uno = await createGenerator(unoConfig)
  const { css } = await uno.generate(dialogClasses, { preflights: false })
  expect(css).toContain(".h-\\[60vh\\]{height:60vh;}")
  expect(css).toMatch(/\.min-h-0\{min-height:(?:0|calc\(var\(--spacing\)\s*\*\s*0\));\}/)
  expect(css).toContain(".flex-auto{flex:1 1 auto;}")
  expect(css).not.toContain("flex:1 1 0%")
  locked.reject(Object.assign(new Error("No password given"), { name: "PasswordException" }))
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe(i18n.global.t("files.pdfPasswordRequired"))
  expect(view.find("[data-pdf-retry]").exists()).toBe(false)
  view.unmount()
})

test("supports toolbar zoom, debounced smooth pinch/wheel zoom without redundant text extraction, and direct page jump", async () => {
  vi.useFakeTimers()
  const pages = [page("Page one"), page("Page two"), page("Page three"), page("Page four")]
  load(Promise.resolve(documentWith(...pages)))

  let actions: PreviewToolbarAction[] = []
  const Host = defineComponent({
    setup() {
      provide(registerPreviewActionsKey, next => { actions = next })
      return () => h(PdfPreview, { title: "Manual.pdf", content: "blob:manual", mode: "tab" })
    },
  })
  const view = mount(Host, { global: { plugins: [i18n] } })
  await flushPromises()

  expect(actions.map(a => a.id)).toEqual(["zoom-in", "zoom-out", "reset"])
  expect(view.get("canvas").attributes("width")).toBe("640")
  expect(pages[0]!.getTextContent).toHaveBeenCalledOnce()

  // Accessible page status description is linked to the page-number input via aria-describedby.
  const input = view.get("[data-pdf-page-input]")
  const describedBy = input.attributes("aria-describedby")
  expect(describedBy).toBeTruthy()
  expect(view.get(`#${describedBy}`).text()).toBe(i18n.global.t("files.pdfPage", { page: 1, total: 4 }))

  // Pending zoom render keeps the previous canvas visible without flashing the loading overlay.
  const zoomRender = Promise.withResolvers<void>()
  pages[0]!.render.mockReturnValueOnce({ promise: zoomRender.promise, cancel: vi.fn() })
  actions.find(a => a.id === "zoom-in")!.onClick()
  await flushPromises()
  expect(view.find('[role="status"]').exists()).toBe(false)
  expect(view.findAll("canvas")).toHaveLength(1)
  expect(view.get("canvas").attributes("width")).toBe("640")

  zoomRender.resolve()
  await flushPromises()
  expect(view.get("canvas").attributes("width")).toBe("800")
  expect(view.get("[data-pdf-zoom-readout]").text()).toBe("125%")
  // Pure zoom re-render must NOT re-extract page.getTextContent().
  expect(pages[0]!.getTextContent).toHaveBeenCalledOnce()
  expect(view.text()).toContain("Page one")

  // Unmodified wheel scrolls normally (not prevented).
  const plainWheel = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true })
  view.get("[data-pdf-preview]").element.dispatchEvent(plainWheel)
  expect(plainWheel.defaultPrevented).toBe(false)

  // Rapid macOS trackpad pinch ticks update CSS layout & readout smoothly without spawning a render storm.
  actions.find(a => a.id === "reset")!.onClick()
  await flushPromises()
  const rendersBeforePinch = pages[0]!.render.mock.calls.length

  for (let i = 0; i < 6; i++) {
    const tick = new WheelEvent("wheel", { deltaY: -12, deltaMode: 0, bubbles: true, cancelable: true })
    Object.defineProperty(tick, "ctrlKey", { value: true })
    view.get("[data-pdf-preview]").element.dispatchEvent(tick)
  }
  const lineWheel = new WheelEvent("wheel", { deltaY: -2, deltaMode: 1, bubbles: true, cancelable: true })
  Object.defineProperty(lineWheel, "metaKey", { value: true })
  view.get("[data-pdf-preview]").element.dispatchEvent(lineWheel)
  await flushPromises()

  expect(lineWheel.defaultPrevented).toBe(true)
  expect(view.get("[data-pdf-zoom-readout]").text()).toBe("152%")
  expect(pages[0]!.render.mock.calls.length).toBe(rendersBeforePinch)

  vi.advanceTimersByTime(95)
  await flushPromises()
  expect(pages[0]!.render.mock.calls.length).toBe(rendersBeforePinch + 1)
  expect(view.get("canvas").attributes("width")).toBe("970")
  expect(pages[0]!.getTextContent).toHaveBeenCalledOnce()

  actions.find(a => a.id === "reset")!.onClick()
  await flushPromises()
  expect(view.find("[data-pdf-zoom-readout]").exists()).toBe(false)
  expect(view.get("canvas").attributes("width")).toBe("640")

  // Direct numeric page jump + clamping + invalid input revert
  await input.setValue("3")
  await view.get("form").trigger("submit")
  await flushPromises()
  expect(pages[2]!.render).toHaveBeenCalledOnce()
  expect(pages[2]!.getTextContent).toHaveBeenCalledOnce()
  expect(view.text()).toContain("Page three")

  await input.setValue("99")
  await input.trigger("blur")
  await flushPromises()
  expect((input.element as HTMLInputElement).value).toBe("4")
  expect(view.text()).toContain("Page four")

  await input.setValue("invalid")
  await input.trigger("blur")
  await flushPromises()
  expect((input.element as HTMLInputElement).value).toBe("4")

  // Escape only intercepts when uncommitted edits exist, allowing dialog/fullscreen Escape when clean.
  const cleanEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
  input.element.dispatchEvent(cleanEsc)
  expect(cleanEsc.defaultPrevented).toBe(false)

  await input.setValue("2")
  const dirtyEsc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
  input.element.dispatchEvent(dirtyEsc)
  await flushPromises()
  expect(dirtyEsc.defaultPrevented).toBe(true)
  expect((input.element as HTMLInputElement).value).toBe("4")

  view.unmount()
  expect(actions).toEqual([])
})

test("flushes pending wheel zoom on page change, retries failed text extraction, handles collapsed-width page transitions, and resets dirty pageInput on reload", async () => {
  vi.useFakeTimers()
  const p1 = page("Recovered page one")
  p1.getTextContent.mockRejectedValueOnce(new Error("Transient worker error"))
  const p2 = page("Page two content")
  load(Promise.resolve(documentWith(p1, p2)))
  load(Promise.resolve(documentWith(page("Second doc page one"), page("Second doc page two"))))

  const view = mount(PdfPreview, {
    props: { title: "Manual.pdf", content: "blob:doc-1", mode: "tab" },
    global: { plugins: [i18n] },
  })
  await flushPromises()

  // Rejected getTextContent() does not poison the extraction cache; the next render retries and succeeds.
  expect(p1.getTextContent).toHaveBeenCalledTimes(1)
  expect(view.text()).not.toContain("Recovered page one")

  const zoomTick1 = new WheelEvent("wheel", { deltaY: -50, deltaMode: 0, bubbles: true, cancelable: true })
  Object.defineProperty(zoomTick1, "ctrlKey", { value: true })
  view.get("[data-pdf-preview]").element.dispatchEvent(zoomTick1)
  vi.advanceTimersByTime(95)
  await flushPromises()
  expect(p1.getTextContent).toHaveBeenCalledTimes(2)
  expect(view.text()).toContain("Recovered page one")

  // Navigating pages within the 90 ms wheel debounce window flushes the zoom immediately and renders the new page once.
  const zoomTick2 = new WheelEvent("wheel", { deltaY: -50, deltaMode: 0, bubbles: true, cancelable: true })
  Object.defineProperty(zoomTick2, "ctrlKey", { value: true })
  view.get("[data-pdf-preview]").element.dispatchEvent(zoomTick2)
  await view.get("[data-pdf-next]").trigger("click")
  await flushPromises()
  expect(p2.render).toHaveBeenCalledTimes(1)
  expect(view.get("canvas").attributes("width")).toBe("954")
  vi.advanceTimersByTime(120)
  await flushPromises()
  expect(p2.render).toHaveBeenCalledTimes(1)

  // Navigating pages while collapsed (width === 0) still resets scrollTop and stale pageText when re-shown.
  const scrollViewport = view.get("[data-pdf-preview] .overflow-auto").element as HTMLElement
  scrollViewport.scrollTop = 180
  measuredWidth.value = 0
  await flushPromises()
  await view.get("[data-pdf-previous]").trigger("click")
  await flushPromises()
  measuredWidth.value = 640
  await flushPromises()
  expect(scrollViewport.scrollTop).toBe(0)
  expect(view.text()).toContain("Recovered page one")
  expect(view.text()).not.toContain("Page two content")

  // Uncommitted dirty pageInput text on page 1 resets to "1" when props.content changes to a new PDF.
  const input = view.get("[data-pdf-page-input]")
  await input.setValue("dirty-draft")
  expect((input.element as HTMLInputElement).value).toBe("dirty-draft")
  await view.setProps({ content: "blob:doc-2" })
  await flushPromises()
  expect((view.get("[data-pdf-page-input]").element as HTMLInputElement).value).toBe("1")
  expect(view.text()).toContain("Second doc page one")

  view.unmount()
})
