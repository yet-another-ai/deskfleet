import { flushPromises, mount } from "@vue/test-utils"
import { beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import PdfPreview from "./PdfPreview.vue"

const { getDocument } = vi.hoisted(() => ({ getDocument: vi.fn() }))
vi.mock("pdfjs-dist/legacy/build/pdf.mjs", () => ({ getDocument, GlobalWorkerOptions: {} }))
vi.mock("@vueuse/core", async importOriginal => {
  const actual = await importOriginal<typeof import("@vueuse/core")>()
  const { ref } = await import("vue")
  return { ...actual, useElementSize: () => ({ width: ref(640), height: ref(480) }) }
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

beforeEach(() => { getDocument.mockReset() })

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
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "https://example.test/old.pdf", mode: "window" }, global: { plugins: [i18n] } })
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

test("explains when a PDF requires a password", async () => {
  const locked = Promise.withResolvers<ReturnType<typeof documentWith>>()
  load(locked.promise)
  const view = mount(PdfPreview, { props: { title: "Report.pdf", content: "blob:locked", mode: "dialog" }, global: { plugins: [i18n] } })
  await flushPromises()
  locked.reject(Object.assign(new Error("No password given"), { name: "PasswordException" }))
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe(i18n.global.t("files.pdfPasswordRequired"))
  expect(view.find("[data-pdf-retry]").exists()).toBe(false)
  view.unmount()
})
