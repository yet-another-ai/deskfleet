import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import { getClient } from "@deskfleet/client/platform"
import { parseRendererWindowHash } from "@deskfleet/client/session-window"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { HTML_PREVIEW_DOCUMENT } from "../../build/html-preview-asset.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import PreviewViewer from "./PreviewViewer.vue"

afterEach(async () => {
  await router.replace("/")
  window.location.hash = ""
  vi.restoreAllMocks()
})

test("preserves local resourceRequest (without window-scoped grantId) when popping out a local file preview", async () => {
  const bytes = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
  const localRequest: FileResourceRequest = {
    target: { kind: "local", grantId: "window-1-grant" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  }
  const readResource = vi.fn().mockResolvedValue({
    name: "diagram.png",
    data: bytes,
    mimeType: "image/png",
    canOpen: true,
  })
  const api = { ...getClient().files!, readResource } as unknown as FilesApi
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:diagram")
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)

  const pinia = createPinia()
  const view = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      kind: "image",
      content: localRequest.uri,
      resourceRequest: localRequest,
      api,
      mode: "tab",
    },
    global: { plugins: [pinia, router, i18n] },
  })
  await flushPromises()
  expect(readResource).toHaveBeenCalledExactlyOnceWith(localRequest)

  await view.get('[data-preview-action="show-in-new-window"]').trigger("click")
  await flushPromises()
  expect(openSpy).toHaveBeenCalledOnce()

  const parsed = parseRendererWindowHash(new URL(String(openSpy.mock.calls[0]![0])).hash)
  expect(parsed).toMatchObject({
    mode: "chromeless",
    path: "/sessions/local-session-1",
    panelId: "preview:popout",
  })
  const state = JSON.parse(parsed!.panelState!) as {
    request: {
      kind: string
      item: {
        kind: string
        content?: string
        resourceRequest?: FileResourceRequest
      }
    }
  }
  expect(state.request.item.content).toBe(localRequest.uri)
  expect(state.request.item.resourceRequest).toEqual({
    target: { kind: "local" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  })
  view.unmount()

  // Reopening in the popped-out window reloads the full local file cleanly using the preserved resourceRequest.
  const reopened = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      ...state.request.item,
      api,
      mode: "tab",
    },
    global: { plugins: [createPinia(), router, i18n] },
  })
  await flushPromises()
  expect(readResource).toHaveBeenLastCalledWith({
    target: { kind: "local" },
    sessionId: "local-session-1",
    uri: "./images/diagram.png",
    basePath: "/work/docs/README.md",
  })
  expect(reopened.find("img").exists()).toBe(true)
  reopened.unmount()
})

const videoRequest: FileResourceRequest = {
  target: { kind: "machine", teamId: "team", machineId: "machine" },
  sessionId: "session", uri: "file:///work/demo.mp4",
}
const stream = (id: string) => ({ id, url: `/media/${id}`, name: "demo.mp4", mimeType: "video/mp4" })
function videoPreview(api: Partial<FilesApi>) {
  return mount(PreviewViewer, {
    props: { content: videoRequest.uri, resourceRequest: videoRequest, mode: "focus", api: api as FilesApi },
    global: { plugins: [createPinia(), router, i18n] },
  })
}

test("a player error releases its stream and keeps retry and scoped download available", async () => {
  const openMedia = vi.fn().mockResolvedValueOnce(stream("first")).mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(stream("retry"))
  const releaseMedia = vi.fn().mockResolvedValue(undefined), readResource = vi.fn(), saveResource = vi.fn()
  const view = videoPreview({ openMedia, releaseMedia, readResource, saveResource })
  await flushPromises()
  await view.get("video").trigger("error")
  expect(releaseMedia).toHaveBeenCalledExactlyOnceWith("first")
  await view.get('[data-preview-action="download"]').trigger("click")
  expect(saveResource).toHaveBeenCalledExactlyOnceWith(videoRequest)
  await view.get('[data-preview-action="retry"]').trigger("click")
  await flushPromises()
  expect(view.get('[role="alert"]').text()).toBe("Offline")
  await view.get('[data-preview-action="retry"]').trigger("click")
  await flushPromises()
  expect(view.get("video").attributes("src")).toBe("/media/retry")
  expect(readResource).not.toHaveBeenCalled()
  view.unmount()
  expect(releaseMedia.mock.calls).toEqual([["first"], ["retry"]])
})

test("a codec error keeps open and reveal available for a file on this machine", async () => {
  const openResource = vi.fn(), revealResource = vi.fn(), releaseMedia = vi.fn().mockResolvedValue(undefined)
  const view = videoPreview({
    openMedia: vi.fn().mockResolvedValue({ ...stream("local"), canOpen: true }),
    openResource, revealResource, releaseMedia,
  })
  await flushPromises()
  await view.get("video").trigger("error")
  expect(view.find('[data-preview-action="download"]').exists()).toBe(false)
  await view.get('[data-preview-action="open"]').trigger("click")
  await view.get('[data-preview-action="reveal"]').trigger("click")
  expect(openResource).toHaveBeenCalledExactlyOnceWith(videoRequest)
  expect(revealResource).toHaveBeenCalledExactlyOnceWith(videoRequest)
  view.unmount()
  expect(releaseMedia).toHaveBeenCalledExactlyOnceWith("local")
})

test("late stream completions release through their original file API without replacing current playback", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof stream>>()
  const releaseOld = vi.fn().mockResolvedValue(undefined), releaseCurrent = vi.fn().mockResolvedValue(undefined)
  const view = videoPreview({ openMedia: () => pending.promise, releaseMedia: releaseOld })
  const openMedia = vi.fn().mockResolvedValue(stream("current"))
  const resourceRequest = { ...videoRequest, target: { kind: "machine" as const, teamId: "other", machineId: "machine" } }
  await view.setProps({ resourceRequest, api: { openMedia, releaseMedia: releaseCurrent } as unknown as FilesApi })
  await flushPromises()
  pending.resolve(stream("old"))
  await flushPromises()
  await view.setProps({ resourceRequest: { ...resourceRequest } })
  expect(openMedia).toHaveBeenCalledExactlyOnceWith(resourceRequest)
  expect(releaseOld).toHaveBeenCalledExactlyOnceWith("old")
  expect(view.get("video").attributes("src")).toBe("/media/current")
  view.unmount()
  expect(releaseCurrent).toHaveBeenCalledExactlyOnceWith("current")
})

test("hosts without streaming and local targets keep the bounded preview and Blob download path", async () => {
  const openMedia = vi.fn().mockResolvedValue(null), releaseMedia = vi.fn(), saveResource = vi.fn()
  const readResource = vi.fn().mockResolvedValue({ name: "demo.mp4", mimeType: "video/mp4", data: Uint8Array.of(1) })
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:demo")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const view = videoPreview({ openMedia, releaseMedia, saveResource, readResource })
  await flushPromises()
  expect(view.get("video").attributes("src")).toBe("blob:demo")
  await view.get("video").trigger("error")
  expect(view.find("video").exists()).toBe(false)
  expect(revoke).not.toHaveBeenCalled()
  await view.get('[data-preview-action="download"]').trigger("click")
  expect(click).toHaveBeenCalledOnce()
  expect(saveResource).not.toHaveBeenCalled()
  await view.setProps({ resourceRequest: { ...videoRequest, target: { kind: "local" } } })
  await flushPromises()
  expect(openMedia).toHaveBeenCalledExactlyOnceWith(videoRequest)
  expect(readResource).toHaveBeenCalledTimes(2)
  view.unmount()
  expect(revoke).toHaveBeenCalledTimes(2)
  expect(releaseMedia).not.toHaveBeenCalled()
})

test("masks the HTML preview iframe during splitter drags", async () => {
  const pinia = createPinia()
  const view = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      filename: "index.html",
      text: "<!doctype html><html><body><h1>Hello</h1></body></html>",
      mimeType: "text/html",
      mode: "tab",
    },
    global: { plugins: [pinia, router, i18n] },
  })
  await flushPromises()
  await view.get('[data-preview-action="preview-html"]').trigger("click")
  await flushPromises()
  const frame = view.get("iframe[data-html-preview]")
  expect(frame.classes()).not.toContain("pointer-events-none")
  const sash = document.createElement("div")
  sash.className = "dv-sash"
  document.body.appendChild(sash)
  sash.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }))
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").classes()).toContain("pointer-events-none")
  document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }))
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").classes()).not.toContain("pointer-events-none")
  sash.remove()
  view.unmount()
})

test("updates HTML previews in place on text and data-URL changes without remounting the outer frame", async () => {
  const view = mount(PreviewViewer, {
    attachTo: document.body,
    props: {
      filename: "report.html",
      title: "Draft 1",
      text: "<h1>Initial</h1>",
      mimeType: "text/html",
      mode: "tab",
      source: { sessionId: "s-1", itemId: "item-1" },
    },
    global: { plugins: [createPinia(), router, i18n] },
  })
  await flushPromises()
  await view.get('[data-preview-action="preview-html"]').trigger("click")
  await flushPromises()

  const frame = view.get("iframe[data-html-preview]")
  const initialElement = frame.element
  const postMessage = vi.fn()
  Object.defineProperty(initialElement, "contentWindow", { value: { postMessage }, configurable: true })
  await frame.trigger("load")
  expect(postMessage).toHaveBeenCalledExactlyOnceWith({ html: "<h1>Initial</h1>" }, "*")

  // Updating text + title keeps the HTML preview lens active without remounting the outer shell.
  await view.setProps({ text: "<h1>Updated text</h1>", title: "Draft 2" })
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").element).toBe(initialElement)
  expect(postMessage).toHaveBeenCalledTimes(2)
  expect(postMessage).toHaveBeenLastCalledWith({ html: "<h1>Updated text</h1>" }, "*")

  // Non-HTML prop updates do not re-post unchanged HTML.
  await view.setProps({ title: "Final Report" })
  await flushPromises()
  expect(postMessage).toHaveBeenCalledTimes(2)

  // Updating a data:text/html URL also updates in place without resetting back to Source.
  await view.setProps({
    text: undefined,
    content: "data:text/html;charset=utf-8,%3Ch1%3EFrom%20Data%20URL%3C%2Fh1%3E",
  })
  await flushPromises()
  expect(view.get("iframe[data-html-preview]").element).toBe(initialElement)
  expect(postMessage).toHaveBeenCalledTimes(3)
  expect(postMessage).toHaveBeenLastCalledWith({ html: "<h1>From Data URL</h1>" }, "*")

  // If the outer iframe reloads (e.g. Dockview panel reparenting), onLoad re-hydrates the frame.
  await frame.trigger("load")
  expect(postMessage).toHaveBeenCalledTimes(4)
  expect(postMessage).toHaveBeenLastCalledWith({ html: "<h1>From Data URL</h1>" }, "*")

  // Switching to a different preview item resets back to the format's default ("source") view.
  await view.setProps({ source: { sessionId: "s-1", itemId: "item-2" }, content: undefined, text: "<h1>Other</h1>" })
  await flushPromises()
  expect(view.find("iframe[data-html-preview]").exists()).toBe(false)
  view.unmount()
})

test("shared html-preview.html shell rejects untrusted senders, navigates #stage to blob URLs, and revokes Blob URLs on replacement and load", () => {
  const parsed = new DOMParser().parseFromString(HTML_PREVIEW_DOCUMENT, "text/html")
  const stageTemplate = parsed.getElementById("stage") as HTMLIFrameElement | null
  expect(stageTemplate?.getAttribute("sandbox")).toBe("allow-scripts allow-forms")

  const hostContainer = document.createElement("div")
  const stage = document.createElement("iframe")
  stage.id = "stage"
  stage.setAttribute("sandbox", stageTemplate?.getAttribute("sandbox") ?? "")
  hostContainer.appendChild(stage)
  document.body.appendChild(hostContainer)

  const listeners: { type: string; fn: EventListener }[] = []
  const origAdd = window.addEventListener.bind(window)
  vi.spyOn(window, "addEventListener").mockImplementation(((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
    if (typeof listener === "function") listeners.push({ type, fn: listener })
    origAdd(type, listener, options)
  }) as typeof window.addEventListener)

  let blobCounter = 0
  const createSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:null/preview-${++blobCounter}`)
  const revokeSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})

  try {
    const scriptCode = parsed.querySelector("script")?.textContent ?? ""
    new Function(scriptCode)()

    // Ignore messages from non-parent sources or malformed payloads.
    window.dispatchEvent(new MessageEvent("message", { data: { html: "<h1>Spoof</h1>" }, source: null }))
    window.dispatchEvent(new MessageEvent("message", { data: { html: 123 }, source: window.parent }))
    expect(createSpy).not.toHaveBeenCalled()

    // First parent message creates blob:null/preview-1 and navigates #stage.
    window.dispatchEvent(new MessageEvent("message", { data: { html: "<h1>First</h1>" }, source: window.parent }))
    expect(createSpy).toHaveBeenCalledTimes(1)
    expect(stage.getAttribute("src")).toBe("blob:null/preview-1")
    expect(revokeSpy).not.toHaveBeenCalled()

    // Superseding parent message before #stage finishes loading revokes preview-1 immediately.
    window.dispatchEvent(new MessageEvent("message", { data: { html: "<h1>Second</h1>" }, source: window.parent }))
    expect(createSpy).toHaveBeenCalledTimes(2)
    expect(revokeSpy).toHaveBeenCalledExactlyOnceWith("blob:null/preview-1")
    expect(stage.getAttribute("src")).toBe("blob:null/preview-2")

    // Once #stage finishes loading, preview-2 is revoked immediately and pagehide does not double-revoke.
    stage.dispatchEvent(new Event("load"))
    expect(revokeSpy).toHaveBeenCalledTimes(2)
    expect(revokeSpy).toHaveBeenLastCalledWith("blob:null/preview-2")
    window.dispatchEvent(new Event("pagehide"))
    expect(revokeSpy).toHaveBeenCalledTimes(2)
  } finally {
    for (const { type, fn } of listeners) window.removeEventListener(type, fn)
    hostContainer.remove()
  }
})

test("decodes non-UTF-8 CSVs cleanly, switches encoding in one click across Table and Source views, and renders single-row CSVs in tbody", async () => {
  const prevLocale = i18n.global.locale.value
  i18n.global.locale.value = "en-US"
  try {
    // Non-CSV base64 data URLs (e.g. inline images) must NOT eagerly atob-decode bytes on mount.
    const atobSpy = vi.spyOn(globalThis, "atob")
    const imgView = mount(PreviewViewer, {
      attachTo: document.body,
      props: {
        content: "data:image/png;base64,iVBORw0KGgo=",
        mimeType: "image/png",
        mode: "inline",
      },
      global: { plugins: [createPinia(), router, i18n] },
    })
    await flushPromises()
    expect(atobSpy).not.toHaveBeenCalled()
    imgView.unmount()
    atobSpy.mockRestore()

    // GB18030 counterexample: "张吕,垺\r\n李明,北京" (under en-US defaults to Windows-1252 until switched to GB18030)
    const gb18030 = new Uint8Array([
      0xd5, 0xc5, 0xc2, 0xc0, 0x2c, 0x88, 0xa1, 0x0d, 0x0a,
      0xc0, 0xee, 0xc3, 0xf7, 0x2c, 0xb1, 0xb1, 0xbe, 0xa9,
    ])

    const view = mount(PreviewViewer, {
      attachTo: document.body,
      props: {
        filename: "metrics.csv",
        mimeType: "text/csv",
        data: gb18030,
        mode: "tab",
      },
      global: { plugins: [createPinia(), router, i18n] },
    })
    await flushPromises()
    expect(view.find('[role="alert"]').exists()).toBe(false)
    expect(view.get('[data-csv-encoding="windows-1252"]').attributes("aria-pressed")).toBe("true")

    // Clicking an incompatible encoding (UTF-8 on GB18030 bytes) renders replacement chars while keeping picker interactive.
    await view.get('[data-csv-encoding="utf-8"]').trigger("click")
    await flushPromises()
    expect(view.find("[data-csv-encoding-picker]").exists()).toBe(true)
    expect(view.get('[data-csv-encoding="utf-8"]').attributes("aria-pressed")).toBe("true")
    expect(view.get("table").text()).toContain("\uFFFD")

    // One-click switch back to GB18030 updates both the CSV table and the Source lens.
    await view.get('[data-csv-encoding="gb18030"]').trigger("click")
    await flushPromises()
    expect(view.get('[data-csv-encoding="gb18030"]').attributes("aria-pressed")).toBe("true")
    expect(view.findAll("thead th").map(th => th.text())).toEqual(["张吕", "垺"])
    expect(view.findAll("tbody td").map(td => td.text())).toEqual(["李明", "北京"])

    // Updating props.data in place to a new UTF-8 payload resets the manual GB18030 override back to UTF-8.
    await view.setProps({ data: new TextEncoder().encode("id,status\n1,ok") })
    await flushPromises()
    expect(view.get('[data-csv-encoding="utf-8"]').attributes("aria-pressed")).toBe("true")
    expect(view.findAll("thead th").map(th => th.text())).toEqual(["id", "status"])

    // Active UI locale (zh-cmn-Hans-CN) defaults GB18030 bytes automatically across Table and Source views.
    i18n.global.locale.value = "zh-cmn-Hans-CN"
    await view.setProps({ data: new Uint8Array(gb18030) })
    await flushPromises()
    expect(view.get('[data-csv-encoding="gb18030"]').attributes("aria-pressed")).toBe("true")
    await view.get('[data-preview-action="source"]').trigger("click")
    await flushPromises()
    expect(view.text()).toContain("张吕,垺")
    expect(view.text()).toContain("李明,北京")
    i18n.global.locale.value = "en-US"

    // Shift_JIS counterexample via base64 data URL ("漾,A") + 1-click Shift_JIS selection
    await view.setProps({
      data: undefined,
      content: "data:text/csv;base64,4EAsQQ==",
    })
    await view.get('[data-preview-action="preview-csv"]').trigger("click")
    await flushPromises()
    await view.get('[data-csv-encoding="shift_jis"]').trigger("click")
    await flushPromises()
    expect(view.find("thead").exists()).toBe(false)
    expect(view.findAll("tbody tr")).toHaveLength(1)
    expect(view.findAll("tbody td").map(td => td.text())).toEqual(["漾", "A"])

    // Single-row UTF-8 CSV renders in tbody without thead.
    await view.setProps({ content: undefined, data: new TextEncoder().encode("2026-Q4,Passed,99.98%") })
    await flushPromises()
    expect(view.get('[data-csv-encoding="utf-8"]').attributes("aria-pressed")).toBe("true")
    expect(view.find("thead").exists()).toBe(false)
    expect(view.findAll("tbody tr")).toHaveLength(1)
    expect(view.findAll("tbody td").map(td => td.text())).toEqual(["2026-Q4", "Passed", "99.98%"])

    // 0-byte empty CSV hides the encoding picker and shows the empty message.
    await view.setProps({ data: new Uint8Array(0) })
    await flushPromises()
    expect(view.find("[data-csv-encoding-picker]").exists()).toBe(false)

    // NUL-containing binary payload fails cleanly instead of rendering garbage.
    await view.setProps({ data: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x00, 0x01) })
    await flushPromises()
    expect(view.find("[data-csv-encoding-picker]").exists()).toBe(false)
    expect(view.find('[role="alert"]').exists()).toBe(true)
    view.unmount()
  } finally {
    i18n.global.locale.value = prevLocale
  }
})
