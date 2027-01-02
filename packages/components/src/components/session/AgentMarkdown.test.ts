import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { client, getClient } from "@deskfleet/client/platform"
import { parseRendererWindowHash } from "@deskfleet/client/session-window"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { computed, ref } from "vue"
import { afterAll, afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest"
import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { conversationContextKey, pagedConversationKey } from "../../composables/useConversationViewport.ts"
import { mermaidUiPlugin } from "../../plugins/mermaid/plugin.ts"
import { previewUiPlugin } from "../../plugins/preview/plugin.ts"
import { router } from "../../router/index.ts"
import { previewSdkKey } from "../../sdk/index.ts"
import * as agentMarkdown from "../../services/agent-markdown.ts"
import { agentResourceContextKey, type AgentResourceContext } from "../../services/agent-resources.ts"
import * as mermaidService from "../../plugins/mermaid/mermaid.ts"
import * as springScroll from "../../services/spring-scroll.ts"
import { APPEARANCE_STORAGE_KEY, useAppearanceStore } from "../../stores/appearance.ts"
import { performPreviewLocateDom } from "../../stores/previews.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import AgentMarkdown from "./AgentMarkdown.vue"
import PreviewViewer from "./PreviewViewer.vue"

const originalFiles = client.files
let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia>
let uiShell: TestUiShellContext | undefined
// Session route is shared; compile once so Mermaid locate navigation cannot cold-load under CI load.
beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin, mermaidUiPlugin] })
  await import("../../views/SessionView.vue")
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})
beforeEach(() => { localStorage.removeItem(APPEARANCE_STORAGE_KEY); pinia = createPinia(); setActivePinia(pinia) })
const context = () => ref<AgentResourceContext>({ target: { kind: "machine", machineId: "42", teamId: "7" }, sessionId: "12" })
function render(files: Partial<FilesApi>, text: string, value = context()) {
  client.files = files as FilesApi
  wrapper = mount(AgentMarkdown, {
    attachTo: document.body,
    props: { text },
    global: {
      plugins: [i18n, router],
      stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } },
      provide: { [agentResourceContextKey as symbol]: computed(() => value.value) },
    },
  })
  return wrapper
}
afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  disposePinia(pinia)
  localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  client.files = originalFiles
  await router.replace("/")
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

test("streamed content renders without waiting for viewport or idle callbacks", async () => {
  // Neither viewport notifications nor idle callbacks should gate streamed text.
  vi.stubGlobal("IntersectionObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
  const idle = vi.fn(() => 1)
  vi.stubGlobal("requestIdleCallback", idle)
  vi.stubGlobal("cancelIdleCallback", vi.fn())
  const view = render({}, "First paragraph.")
  await view.setProps({ final: false })
  const text = Array.from({ length: 64 }, (_, i) => `Paragraph ${i} with **bold ${i}**.`).join("\n\n")
  await view.setProps({ text })
  await flushPromises()
  await vi.waitFor(() => expect(view.findAll("strong")).toHaveLength(64))
  await view.setProps({ final: true, text: `${text}\n\nFinished **answer**.` })
  await flushPromises()
  await vi.waitFor(() => expect(view.findAll("strong")).toHaveLength(65))
  expect(view.text()).toContain("Finished answer.")
  expect(view.find("[data-markstream-viewport-pending]").exists()).toBe(false)
})

test("a paged Session keeps all loaded paragraphs in flow, including rich replies", async () => {
  const text = Array.from({ length: 180 }, (_, i) => `Paragraph **${i}** with *emphasis* and \`<img>\`.`).join("\n\n")
  const view = wrapper = mount(AgentMarkdown, {
    attachTo: document.body,
    props: { text, final: true },
    global: { plugins: [i18n, router], provide: {
      [conversationContextKey as symbol]: true, [pagedConversationKey as symbol]: ref(true),
    } },
  })
  await flushPromises()
  expect(view.findAll("strong")).toHaveLength(180)
  expect(view.get("em").text()).toBe("emphasis")
  expect(view.get("code").text()).toBe("<img>")
  expect(view.find("img").exists()).toBe(false)
  const setup = vi.spyOn(agentMarkdown, "createAgentMarkdownParser")
  await view.setProps({ text: `[Source](https://example.com)\n\n${text}` })
  await flushPromises()
  expect(view.findAll("strong")).toHaveLength(180)
  expect(view.get("a").text()).toBe("Source")
  await view.setProps({ text: ':codex-file-citation{path="/tmp/report.md"}' })
  await flushPromises()
  expect(view.get("a").text()).toBe("report.md")
  expect(setup).not.toHaveBeenCalled()
})

test("a paged answer keeps its paragraph when streaming finishes", async () => {
  const view = wrapper = mount(AgentMarkdown, {
    props: { text: "First **paragraph**.\n\nNext", final: false },
    global: { plugins: [i18n, router], provide: { [pagedConversationKey as symbol]: ref(true) } },
  })
  await flushPromises()
  const first = view.get(".paragraph-node").element
  await view.setProps({ text: "First **paragraph**.\n\nNext paragraph.", final: true })
  await flushPromises()
  expect(view.get(".paragraph-node").element).toBe(first)
  expect(view.text()).toContain("Next paragraph.")
})

test("standalone conversations window Markdown blocks while standalone previews render in full", async () => {
  const text = Array.from({ length: 300 }, (_, i) => `Paragraph **${i}**`).join("\n\n")
  const view = wrapper = mount(AgentMarkdown, {
    attachTo: document.body,
    props: { text },
    global: { plugins: [i18n, router], provide: { [conversationContextKey as symbol]: true } },
  })
  await flushPromises()
  expect(view.findAll("strong").length).toBeGreaterThan(0)
  expect(view.findAll("strong").length).toBeLessThan(300)
  view.unmount()
  const preview = wrapper = mount(AgentMarkdown, {
    attachTo: document.body,
    props: { text },
    global: { plugins: [i18n, router] },
  })
  await flushPromises()
  expect(preview.findAll("strong")).toHaveLength(300)
})

test("mounting another message leaves completed Markdown renderers idle", async () => {
  const updates = vi.fn()
  wrapper = mount(AgentMarkdown, {
    props: { text: "Completed **answer** with `code` and [a link](https://example.com)." },
    global: {
      plugins: [i18n, router],
      mixins: [{ beforeUpdate() { if (this.$options.name === "NodeRenderer") updates() } }],
    },
  })
  await flushPromises()
  updates.mockClear()
  const nextMessage = mount(AgentMarkdown, {
    props: { text: "Another **message**." },
    global: { plugins: [i18n, router] },
  })
  try {
    await flushPromises()
    expect(nextMessage.text()).toContain("Another message.")
    expect(updates).not.toHaveBeenCalled()
  } finally {
    nextMessage.unmount()
  }
})

test("loads images from the executing machine, shares reads through streamed text and releases URLs", async () => {
  let resolve!: (value: { data: Uint8Array; name: string; mimeType: string }) => void
  const readResource = vi.fn(() => new Promise<{ data: Uint8Array; name: string; mimeType: string }>(done => { resolve = done }))
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:chart")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const view = render({ readResource }, "![Chart](/tmp/chart.png)")
  await flushPromises()
  await view.setProps({ text: "![Chart](/tmp/chart.png)\n\nMore text" })
  expect(readResource).toHaveBeenCalledExactlyOnceWith({ target: { kind: "machine", machineId: "42", teamId: "7" }, sessionId: "12", uri: "/tmp/chart.png" })
  resolve({ data: new Uint8Array([1]), name: "chart.png", mimeType: "image/png" })
  await flushPromises()
  expect(view.get("img").attributes("src")).toBe("blob:chart")
  expect(create).toHaveBeenCalledOnce()
  await view.setProps({ text: "Image removed" })
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:chart")
})

test.each(["image/bmp", "image/vnd.microsoft.icon", "image/x-icon"])("renders remote %s images as typed Blob URLs", async mimeType => {
  const readResource = vi.fn().mockResolvedValue({ data: new Uint8Array([1, 2, 3]), name: "preview", mimeType })
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:preview")
  const view = render({ readResource }, "![Preview](/tmp/preview)")
  await flushPromises()
  expect(view.get("img").attributes("src")).toBe("blob:preview")
  const blob = create.mock.calls[0]![0] as Blob
  expect(blob.type).toBe(mimeType)
  expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  expect(view.find("[data-resource-retry]").exists()).toBe(false)
})

test.each([
  ["/work/before.mp4", "video/mp4", "video"],
  ["/work/after.webm", "video/webm", "video"],
  ["./recording", "video/mp4", "video"],
  ["./audio.mp3", "audio/mpeg", "audio"],
])("embeds authorized Markdown media %s with the existing preview actions", async (uri, mimeType, tag) => {
  const readResource = vi.fn().mockResolvedValue({ data: new Uint8Array([1, 2, 3]), name: "recording", mimeType })
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:recording")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const view = render({ readResource }, `![Recording](<${uri}>)`)
  await flushPromises()
  expect(readResource).toHaveBeenCalledExactlyOnceWith({ ...context().value, uri })
  expect(view.get(tag).attributes("src")).toBe("blob:recording")
  expect(view.get(tag).attributes("controls")).toBeDefined()
  expect((create.mock.calls[0]![0] as Blob).type).toBe(mimeType)
  expect(view.find('[data-preview-action="focus"]').exists()).toBe(true)
  expect(view.find('[data-preview-action="show-in-right-tab"]').exists()).toBe(true)
  expect(view.find('[data-preview-action="show-in-new-window"]').exists()).toBe(true)
  await view.setProps({ text: "Recording removed" })
  expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:recording")
})

test("inline remote audio keeps its scoped request across focus, tabs and new windows", async () => {
  const uri = "./voice.mp3"
  const request = { ...context().value, uri, basePath: "/work/notes.md" }
  const media = { id: "scoped-secret", url: "/media/scoped-secret", name: "voice.mp3", mimeType: "audio/mpeg" }
  const openMedia = vi.fn().mockResolvedValue(media), releaseMedia = vi.fn().mockResolvedValue(undefined)
  const readResource = vi.fn(), saveResource = vi.fn()
  const openWindow = vi.spyOn(window, "open").mockReturnValue(null)
  const sdk = peek(uiShell!.uiShell.container, previewSdkKey)
  if (sdk.kind !== "resolved") throw new Error("Expected previewSdkKey")
  const openTab = vi.spyOn(sdk.value, "openPreview")
  const view = render({}, "No clip")
  await view.setProps({ api: { openMedia, releaseMedia, readResource, saveResource } as unknown as FilesApi, basePath: request.basePath, text: `![Audio](${uri})` })
  await flushPromises()
  expect(openMedia).toHaveBeenCalledExactlyOnceWith(request)
  expect(view.get("audio").attributes()).toMatchObject({ src: media.url, preload: "metadata", loading: "lazy" })
  await view.get('[data-preview-action="download"]').trigger("click")
  expect(saveResource).toHaveBeenCalledExactlyOnceWith(request)
  await view.get('[data-preview-action="focus"]').trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.query.preview).toBe(uri)
  expect(router.currentRoute.value.fullPath).not.toContain(media.id)
  await view.get('[data-preview-action="show-in-right-tab"]').trigger("click")
  await view.get('[data-preview-action="show-in-new-window"]').trigger("click")
  const popout = parseRendererWindowHash(new URL(String(openWindow.mock.calls[0]![0])).hash)
  for (const descriptor of [openTab.mock.calls[0]![0], JSON.parse(popout!.panelState!).request.item]) {
    expect(descriptor).toMatchObject({ kind: "audio", content: uri, resourceRequest: request })
    expect(JSON.stringify(descriptor)).not.toContain(media.id)
  }
  await view.setProps({ text: "Audio removed" })
  expect(releaseMedia).toHaveBeenCalledExactlyOnceWith(media.id)
  expect(readResource).not.toHaveBeenCalled()
})

test("local Markdown video retries denied reads and rejects non-media responses", async () => {
  const readResource = vi.fn()
    .mockRejectedValueOnce(new Error("Outside authorized roots"))
    .mockResolvedValueOnce({ data: new Uint8Array([1]), name: "fake.mp4", mimeType: "text/html" })
    .mockResolvedValueOnce({ data: new Uint8Array([1]), name: "clip.mp4", mimeType: "video/mp4" })
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:clip")
  const view = render({ readResource }, "![Clip](/work/clip.mp4)")
  await flushPromises()
  expect(view.get("[data-resource-retry]").attributes("title")).toContain("Outside authorized roots")
  expect(view.find("video").exists()).toBe(false)
  await view.get("[data-resource-retry]").trigger("click")
  await flushPromises()
  expect(create).not.toHaveBeenCalled()
  expect(view.find("video").exists()).toBe(false)
  await view.get("[data-resource-retry]").trigger("click")
  await flushPromises()
  expect(view.get("video").attributes("src")).toBe("blob:clip")
  expect(readResource).toHaveBeenCalledTimes(3)
})

test("discards image completion after changing machines and keeps file links on trusted context", async () => {
  let resolve!: (value: { data: Uint8Array; name: string; mimeType: string }) => void
  const readResource = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done })).mockRejectedValue(new Error("Machine offline"))
  const resolveResource = vi.fn().mockResolvedValue({ name: "report.pdf", path: "/tmp/report.pdf", kind: "file" })
  const create = vi.spyOn(URL, "createObjectURL")
  const resourceContext = context()
  const view = render({ readResource, resolveResource }, "![Chart](chart.png) [Report](file:///tmp/report.pdf)", resourceContext)
  await flushPromises()
  resourceContext.value = { target: { kind: "machine", machineId: "99", teamId: "7" }, sessionId: "12" }
  await flushPromises()
  resolve({ data: new Uint8Array([1]), name: "chart.png", mimeType: "image/png" })
  await flushPromises()
  expect(create).not.toHaveBeenCalled()
  expect(view.get("[data-resource-retry]").attributes("title")).toContain("Machine offline")
  await view.get("a[data-resource-link]").trigger("click")
  expect(resolveResource).toHaveBeenCalledWith({ ...resourceContext.value, uri: "file:///tmp/report.pdf" })
})

test("Codex Office output citations open scoped remote resources and allow binary download", async () => {
  const path = "/work/reports/output/项目方案_12页精简版.pptx"
  const name = "项目方案_12页精简版.pptx"
  const data = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0])
  const resolveResource = vi.fn().mockResolvedValue({ name, path, kind: "file", size: data.length })
  const readResource = vi.fn().mockResolvedValue({ name, data, mimeType: "application/octet-stream" })
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:presentation")
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {})
  const view = render({ resolveResource, readResource }, `已完成。\n\n:codex-file-citation{path="${path}" purpose="output"}`)
  await flushPromises()
  const link = view.get("a[data-resource-link]")
  expect(link.text()).toBe(name)
  expect(view.text()).not.toContain(":codex-file-citation")
  expect(resolveResource).not.toHaveBeenCalled()
  await link.trigger("click")
  await flushPromises()
  const request = { ...context().value, uri: encodeURI(path) }
  expect(resolveResource).toHaveBeenCalledExactlyOnceWith(request)
  expect(readResource).toHaveBeenCalledExactlyOnceWith(request, expect.objectContaining({ onProgress: expect.any(Function) }))
  const button = view.findAll("button").find(button => button.text() === i18n.global.t("files.downloadResource"))!
  expect(button).toBeDefined()
  await button.trigger("click")
  expect(download).toHaveBeenCalledOnce()
  expect(new Uint8Array(await (create.mock.calls[0]![0] as Blob).arrayBuffer())).toEqual(data)
})

test("locates a remounted local image by its file URI before the new blob loads", async () => {
  const pending = Promise.withResolvers<{ data: Uint8Array; name: string; mimeType: string }>()
  const view = render({ readResource: vi.fn(() => pending.promise) }, "![Chart](chart.png)")
  await flushPromises()
  const anchor = view.get('[data-preview="chart.png"]').element
  expect(performPreviewLocateDom({ id: 1, itemId: "chart.png", content: "blob:previous-mount" })).toBe(true)
  expect(anchor.getAttribute("data-preview-located")).toBe("true")
  pending.resolve({ data: new Uint8Array([1]), name: "chart.png", mimeType: "image/png" })
  await flushPromises()
  expect(view.get('[data-preview="chart.png"]').element).toBe(anchor)
  expect(anchor.querySelector("img")).not.toBeNull()
})

test("late image completion after unmount creates no retained URL", async () => {
  let resolve!: (value: { data: Uint8Array; name: string; mimeType: string }) => void
  const readResource = vi.fn(() => new Promise<{ data: Uint8Array; name: string; mimeType: string }>(done => { resolve = done }))
  const create = vi.spyOn(URL, "createObjectURL")
  const view = render({ readResource }, "![Chart](chart.png)")
  await flushPromises()
  view.unmount(); wrapper = undefined
  resolve({ data: new Uint8Array([1]), name: "chart.png", mimeType: "image/png" })
  await flushPromises()
  expect(create).not.toHaveBeenCalled()
})

test("renders mermaid diagrams, toolbar controls, and LaTeX copy button", async () => {
  await router.push("/sessions/12")
  vi.spyOn(mermaidService, "renderMermaidDiagram")
    .mockResolvedValueOnce('<svg data-test-mermaid="ok"><g></g></svg>')
    .mockRejectedValueOnce(new Error("Parse error"))
    .mockResolvedValue('<svg data-test-mermaid="ok"><g></g></svg>')
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  const view = render({}, "```mermaid\ngraph TD\n  A --> B\n```\n\n```mermaid\ninvalid diagram\n```\n\n$$\n\\int_0^1 x^2 \\, dx = \\frac{1}{3}\n$$")
  await flushPromises()

  expect(view.find('[data-preview="mermaid-0"] svg[data-test-mermaid="ok"]').exists()).toBe(true)
  expect(view.get('[data-preview="mermaid-1"] pre code').text()).toBe("invalid diagram")
  expect(view.find('[data-preview-action="locate-message"]').exists()).toBe(false)

  const stage = view.get('[data-preview="mermaid-0"] [data-mermaid-stage]')
  await view.get('[data-preview="mermaid-0"] [data-preview-action="zoom-in"]').trigger("click")
  expect(stage.attributes("style")).toContain("scale(1)")
  await expect.poll(() => stage.attributes("style"), { timeout: 2000 }).toContain("scale(1.25)")
  await view.get('[data-preview="mermaid-0"] [data-preview-action="zoom-out"]').trigger("click")
  await view.get('[data-preview="mermaid-0"] [data-preview-action="zoom-out"]').trigger("click")
  await expect.poll(() => stage.attributes("style"), { timeout: 2000 }).toContain("scale(0.75)")
  await view.get('[data-preview="mermaid-0"] [data-preview-action="reset"]').trigger("click")
  await expect.poll(() => stage.attributes("style"), { timeout: 2000 }).toContain("translate(0px, 0px) scale(1)")

  await view.get('[data-preview="mermaid-0"] [data-preview-action="focus"]').trigger("click")
  await flushPromises()
  expect(router.currentRoute.value.query.previewText).toBe("graph TD\n  A --> B")
  expect(router.currentRoute.value.query.previewKind).toBe("mermaid")

  await view.get('[data-preview="mermaid-0"] [data-preview-action="copy"]').trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith("graph TD\n  A --> B")

  const previewSdk = peek(uiShell!.uiShell.container, previewSdkKey)
  if (previewSdk.kind !== "resolved") throw new Error("Expected previewSdkKey")
  const openPreviewSpy = vi.spyOn(previewSdk.value, "openPreview")

  expect(view.get('[data-preview="mermaid-0"] [data-preview-action="show-in-right-tab"]').attributes("aria-label")).toBe("Show in new tab on the right")
  await view.get('[data-preview="mermaid-0"] [data-preview-action="show-in-right-tab"]').trigger("click")
  expect(openPreviewSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "mermaid",
      text: "graph TD\n  A --> B",
      source: { sessionId: "12", itemId: "mermaid-0" },
    }),
    expect.anything(),
  )

  await view.get('[data-preview="mermaid-0"] [data-preview-action="show-in-new-window"]').trigger("click")
  expect(openSpy).toHaveBeenCalledOnce()
  const popoutUrl = String(openSpy.mock.calls[0]![0])
  const parsedPopout = parseRendererWindowHash(new URL(popoutUrl).hash)
  expect(parsedPopout).toMatchObject({ mode: "chromeless", path: "/sessions/12", panelId: "preview:popout" })
  expect(parsedPopout?.panelState).toContain("graph TD\\n  A --> B")

  // Switch inline Mermaid diagram to source and back via the unified segmented switcher.
  await view.get('[data-preview="mermaid-0"] [data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(view.get('[data-preview="mermaid-0"] pre code').text()).toBe("graph TD\n  A --> B")
  expect(view.get('[data-preview="mermaid-0"] [data-preview-action="source"]').attributes("aria-pressed")).toBe("true")
  await view.get('[data-preview="mermaid-0"] [data-preview-action="preview-mermaid"]').trigger("click")
  await flushPromises()
  expect(view.find('[data-preview="mermaid-0"] svg[data-test-mermaid="ok"]').exists()).toBe(true)

  const inlineDiagram = view.get('[data-preview="mermaid-0"]').element as HTMLElement
  const scrollIntoView = vi.spyOn(springScroll, "springScrollIntoView")
  const tabViewer = mount(PreviewViewer, {
    attachTo: document.body,
    props: { kind: "mermaid", text: "graph TD\n  A --> B", mode: "tab", source: { sessionId: "12", itemId: "mermaid-0" } },
    global: { plugins: [i18n, router] },
  })
  await flushPromises()
  await tabViewer.get('[data-preview-action="locate-message"]').trigger("click")
  await flushPromises()
  expect(scrollIntoView).toHaveBeenCalledWith(inlineDiagram)
  expect(inlineDiagram.dataset.previewLocated).toBe("true")
  tabViewer.unmount()

  const copyButton = view.get("[data-math-copy]")
  await copyButton.trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith("\\int_0^1 x^2 \\, dx = \\frac{1}{3}")
  expect(copyButton.attributes("data-copied")).toBe("true")
})

test("renders generated Markdown fences as inline documents with a source lens", async () => {
  const view = render({}, "```markdown\n# Plan\n\nShip it.\n```")
  await vi.waitFor(() => expect(view.find("[data-markdown-preview]").exists()).toBe(true))
  await vi.waitFor(() => expect(view.text()).toContain("Ship it."))

  expect(view.find("[data-code-block]").exists()).toBe(false)
  expect(view.get('[data-preview-action="preview-markdown"]').attributes("aria-pressed")).toBe("true")

  await view.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(view.get("pre code").text()).toBe("# Plan\n\nShip it.")
})

test("uses a Markdown filename fence as the document title and keeps other fences as code", async () => {
  const view = render({}, "```notes/release.md\n# Notes\n```\n\n```ts\nconst value = 1\n```")
  await vi.waitFor(() => expect(view.find("[data-markdown-preview]").exists()).toBe(true))
  await vi.waitFor(() => expect(view.text()).toContain("Notes"))

  expect(view.text()).toContain("release.md")
  expect(view.findAll("[data-code-block]")).toHaveLength(1)
  expect(view.get("[data-code-block]").text()).toContain("const value = 1")
})

test("renders Mermaid with the selected application theme and updates existing diagrams", async () => {
  const appearance = useAppearanceStore()
  appearance.settings.theme = "light"
  const renderDiagram = vi.spyOn(mermaidService, "renderMermaidDiagram")
    .mockResolvedValue('<svg data-test-mermaid="ok"><g></g></svg>')
  render({}, "```mermaid\ngraph TD\n  A --> B\n```")
  await flushPromises()
  expect(renderDiagram).toHaveBeenLastCalledWith("graph TD\n  A --> B", false)

  appearance.settings.theme = "dark"
  await flushPromises()
  expect(renderDiagram).toHaveBeenLastCalledWith("graph TD\n  A --> B", true)
  appearance.settings.theme = "light"
  await flushPromises()
  expect(renderDiagram).toHaveBeenLastCalledWith("graph TD\n  A --> B", false)
  expect(renderDiagram).toHaveBeenCalledTimes(3)
})

test("Markdown file links send cloneable requests and highlight the requested remote lines", async () => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const resolveResource = vi.fn(async (request: FileResourceRequest) => {
    structuredClone(request)
    return { name: "main.ts", path: "/work/src/main.ts", kind: "file" as const, size: 18, modifiedAt: 0 }
  })
  const readResource = vi.fn(async (request: FileResourceRequest) => {
    structuredClone(request)
    return { name: "main.ts", data: new TextEncoder().encode("first\nsecond\nthird"), mimeType: "text/plain" }
  })
  const view = render({ resolveResource, readResource }, "[Source](./src/main.ts#L2-L3)")
  await flushPromises()
  await view.get("a[data-resource-link]").trigger("click")
  await flushPromises()
  expect(view.findAll("pre .bg-ui-hover").map(line => line.text())).toEqual(["second", "third"])
  expect(scroll).toHaveBeenCalledWith({ block: "center" })
  const expected = { target: { kind: "machine", machineId: "42", teamId: "7" }, sessionId: "12", uri: "./src/main.ts#L2-L3" }
  expect(resolveResource).toHaveBeenCalledExactlyOnceWith(expected)
  expect(readResource).toHaveBeenCalledExactlyOnceWith(expected, { onProgress: expect.any(Function) })
  expect(view.find('[role="alert"]').exists()).toBe(false)
})

test("filesystem links and line references become application resources while rejecting script schemes", async () => {
  const readResource = vi.fn(() => new Promise<never>(() => {}))
  const view = render(
    { readResource },
    '![Chart](/tmp/chart.png) ![Remote](https://example.org/a.png) [Read](file:///tmp/report.md) [Network](<file://server/share/report.md>) [Relative](<file:relative.md>) [Code](./src/main.ts#L12) [line](main.ts:12:4) [path](/src/main.ts:12) [file](</tmp/a"b.txt>) [bad](javascript:alert(1)) [bad](data:text/html,test) [bad](javascript:12) [site](https://example.org/a)',
  )
  await flushPromises()
  const html = view.html()
  expect(html).not.toContain('src="/tmp/chart.png"')
  expect(html).toContain('src="https://example.org/a.png"')
  expect(html).toContain('data-resource-link="file:///tmp/report.md"')
  expect(html).toContain('data-resource-link="file://server/share/report.md"')
  expect(html).toContain('data-resource-link="file:relative.md"')
  expect(html).toContain('data-resource-link="./src/main.ts#L12"')
  expect(html).toContain('data-resource-link="main.ts:12:4"')
  expect(html).toContain('data-resource-link="/src/main.ts:12"')
  expect(html).toContain('data-resource-link="/tmp/a%22b.txt"')
  expect(html).not.toContain('href="file:')
  expect(html).not.toContain('href="javascript:')
  expect(html).not.toContain('href="data:')
  expect(html).not.toContain('data-resource-link="javascript:')
  expect(html).toContain('href="https://example.org/a"')
})

test("renders LaTeX inline, display, and fenced blocks while ignoring plain currency and invalid TeX", async () => {
  const view = render(
    {},
    [
      "Inline $E = mc^2$ and \\(a^2 + b^2 = c^2\\), prices like $10 and $20, escaped \\$30.",
      "",
      "$$",
      "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
      "$$",
      "",
      "\\[",
      "\\sum_{i=1}^n i",
      "\\]",
      "",
      "```latex",
      "\\alpha + \\beta",
      "```",
      "",
      "Broken $\\invalidcommand{$ fallback.",
    ].join("\n"),
  )
  await flushPromises()
  const html = view.html()
  expect(html).toContain("data-math-inline")
  expect(html).toContain("data-math-block")
  expect(html).toContain('data-math-copy="\\int_0^1 x^2 \\, dx = \\frac{1}{3}"')
  expect(html).toContain('data-math-copy="\\alpha + \\beta"')
  expect(html).toContain('class="katex"')
  expect(html).toContain('class="katex-display"')
  expect(html).toContain("prices like $10 and $20, escaped $30.")
  expect(html).toContain('class="ui-math-fallback"')
})

test("streamed file links in HTML details retain their destinations after completion", async () => {
  const view = render({}, "")
  const text = '<details open><summary>Files</summary>\n\n[Network](<file://server/share/report.md>)\n\n- [Relative](<file:relative.md>)\n\n</details>'
  await view.setProps({ text: text.slice(0, 90), final: false })
  await view.setProps({ text, final: true })
  await flushPromises()
  expect(view.findAll("a[data-resource-link]").map(link => link.attributes("data-resource-link"))).toEqual([
    "file://server/share/report.md", "file:relative.md",
  ])
})

test("opens all resource links in a right-side preview tab first and locates the link", async () => {
  await router.push("/sessions/12")
  const resolveResource = vi.fn()
  const view = render({ resolveResource }, "[Fox Cookie](file:///work/fox.3mf) and [Logo](./deskfleet.svg#L2-L2)")
  await flushPromises()

  const links = view.findAll("a[data-resource-link]")
  const previewSdk = peek(uiShell!.uiShell.container, previewSdkKey)
  if (previewSdk.kind !== "resolved") throw new Error("Expected previewSdkKey")
  const openResourceSpy = vi.spyOn(previewSdk.value, "openResource").mockReturnValue(true)

  expect(links).toHaveLength(2)
  await links[0]!.trigger("click")
  await flushPromises()

  expect(resolveResource).not.toHaveBeenCalled()
  expect(openResourceSpy).toHaveBeenLastCalledWith(
    {
      request: {
        target: { kind: "machine", machineId: "42", teamId: "7" },
        sessionId: "12",
        uri: "file:///work/fox.3mf",
      },
      title: "Fox Cookie",
      source: { sessionId: "12" },
    },
    expect.anything(),
  )

  await links[1]!.trigger("click")
  await flushPromises()
  expect(openResourceSpy).toHaveBeenLastCalledWith(
    {
      request: {
        target: { kind: "machine", machineId: "42", teamId: "7" },
        sessionId: "12",
        uri: "./deskfleet.svg#L2-L2",
      },
      title: "Logo",
      source: { sessionId: "12" },
    },
    expect.anything(),
  )

  const linkElement = links[0]!.element as HTMLElement
  const scrollIntoView = vi.spyOn(springScroll, "springScrollIntoView")
  expect(performPreviewLocateDom({
    id: 1,
    content: "blob:fox",
    sessionId: "12",
    itemId: "file:///work/fox.3mf",
  })).toBe(true)
  expect(scrollIntoView).toHaveBeenCalledWith(linkElement)
  expect(linkElement.dataset.previewLocated).toBe("true")
})

test("resource link click targets the component machine runtime even when another Pinia becomes active", async () => {
  await router.push("/sessions/12")
  const previewSdk = peek(uiShell!.uiShell.container, previewSdkKey)
  if (previewSdk.kind !== "resolved") throw new Error("Expected previewSdkKey")
  const openResourceSpy = vi.spyOn(previewSdk.value, "openResource").mockReturnValue(true)

  wrapper = mount(AgentMarkdown, {
    attachTo: document.body,
    props: { text: "- **After**：[after.mp4](file:///tmp/after.mp4)" },
    global: {
      plugins: [i18n, router],
      provide: {
        ...uiShell!.provide,
        [platformClientKey as symbol]: { ...getClient(), target: { id: "machine-42", local: false } },
        [agentResourceContextKey as symbol]: computed(() => context().value),
      },
    },
  })
  await flushPromises()

  const otherPinia = createPinia()
  setActivePinia(otherPinia)
  try {
    await wrapper.get("a[data-resource-link]").trigger("click")
    await flushPromises()
    expect(openResourceSpy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        request: expect.objectContaining({ sessionId: "12", uri: "file:///tmp/after.mp4" }),
        title: "after.mp4",
      }),
      { target: { sessionId: "12", machineId: "machine-42" } },
    )
  } finally {
    disposePinia(otherPinia)
    setActivePinia(pinia)
  }
})

test("renders task list checkboxes inline with visible checkmarks and hides bullets only on unordered task items", async () => {
  const themeTokensCss = readFileSync(resolve(import.meta.dirname, "../../theme-tokens.css"), "utf8")
  const css = readFileSync(resolve(import.meta.dirname, "../../styles.css"), "utf8")
    .replaceAll(/@(?:import|apply)[^;]+;/gu, "")
  const style = document.createElement("style")
  style.textContent = `${themeTokensCss}\n${css}`
  document.head.append(style)
  try {
    const view = wrapper = mount(AgentMarkdown, {
      attachTo: document.body,
      props: {
        text: [
          "- [x] Done item",
          "- [ ] Todo item",
          "- Regular bullet",
          "- Parent bullet",
          "  - [x] Nested task",
          "- [x] Task parent",
          "  - Regular child",
          "- [ ] Multi paragraph",
          "",
          "  Second paragraph",
          "",
          "1. [x] Ordered task",
        ].join("\n"),
      },
      global: {
        plugins: [i18n, router],
        stubs: { transition: false },
      },
    })
    await flushPromises()

    const listItems = view.findAll("li")
    const itemByText = (prefix: string) => listItems.find(item => item.text().trim().startsWith(prefix))!
    const doneItem = itemByText("Done item")
    const todoItem = itemByText("Todo item")
    const regularBullet = itemByText("Regular bullet")
    const parentBullet = itemByText("Parent bullet")
    const nestedTask = itemByText("Nested task")
    const taskParent = itemByText("Task parent")
    const regularChild = itemByText("Regular child")
    const multiParagraph = itemByText("Multi paragraph")
    const orderedTask = itemByText("Ordered task")
    for (const item of [doneItem, todoItem, regularBullet, parentBullet, nestedTask, taskParent, regularChild, multiParagraph, orderedTask]) {
      expect(item).toBeDefined()
    }

    // Verify the exact direct-child paths targeted by the :has(...) bullet-suppression rules in styles.css
    // (happy-dom evaluates complex relative selectors inside :has() globally, so check exact child ownership directly).
    const directTaskCheckbox = (li: Element) => {
      const directParagraph = [...li.children].find(child => child.tagName === "P")
      if (directParagraph?.firstElementChild?.classList.contains("checkbox-node")) return directParagraph.firstElementChild
      const renderer = [...li.children].find(child => child.classList.contains("markdown-renderer"))
      const firstSlot = renderer?.firstElementChild
      const content = firstSlot?.classList.contains("node-slot")
        ? [...firstSlot.children].find(child => child.classList.contains("node-content"))
        : undefined
      const slotParagraph = content ? [...content.children].find(child => child.tagName === "P") : undefined
      return slotParagraph?.firstElementChild?.classList.contains("checkbox-node") ? slotParagraph.firstElementChild : null
    }

    for (const item of [doneItem, todoItem, nestedTask, taskParent, multiParagraph]) {
      expect(item.element.parentElement?.tagName).toBe("UL")
      expect(directTaskCheckbox(item.element), item.html()).not.toBeNull()
    }
    for (const item of [regularBullet, parentBullet, regularChild]) {
      expect(item.element.parentElement?.tagName).toBe("UL")
      expect(directTaskCheckbox(item.element)).toBeNull()
    }
    expect(orderedTask.element.parentElement?.tagName).toBe("OL")
    expect(directTaskCheckbox(orderedTask.element)).not.toBeNull()

    expect(css).toContain(".ui-markdown ul > li:has(> p > .checkbox-node:first-child)")
    expect(css).toContain(".ui-markdown ul > li:has(> .markdown-renderer > .node-slot:first-child > .node-content > p > .checkbox-node:first-child)")

    // Checkboxes sit inline with text and pull into the unordered list gutter only (not over ordered numbers).
    const doneCheckbox = doneItem.get(".checkbox-node").element
    const todoCheckbox = todoItem.get(".checkbox-node").element
    const nestedCheckbox = nestedTask.get(".checkbox-node").element
    const multiParagraphCheckbox = multiParagraph.get(".checkbox-node").element
    const orderedCheckbox = orderedTask.get(".checkbox-node").element
    for (const checkbox of [doneCheckbox, todoCheckbox, nestedCheckbox, multiParagraphCheckbox]) {
      expect(getComputedStyle(checkbox).display).toBe("inline-flex")
      expect(getComputedStyle(checkbox).marginInlineStart).toBe("-1.5em")
    }
    expect(getComputedStyle(orderedCheckbox).display).toBe("inline-flex")
    expect(getComputedStyle(orderedCheckbox).marginInlineStart).not.toBe("-1.5em")

    // Checked checkmark stroke overrides the missing --ms-background token with DeskFleet's action text token.
    const checkedIcon = doneItem.get(".checkbox-checked").element
    const checkedPath = doneItem.get(".checkbox-checked path").element
    const uncheckedIcon = todoItem.get(".checkbox-unchecked").element
    const uncheckedRect = todoItem.get(".checkbox-unchecked rect").element
    expect(getComputedStyle(checkedIcon).color).toBe("#4a5bd4")
    expect(getComputedStyle(checkedPath).stroke).toBe("#ffffff")
    expect(getComputedStyle(uncheckedIcon).color).toBe("#838a9a")
    expect(getComputedStyle(uncheckedRect).fill).toBe("#ffffff")
  } finally {
    style.remove()
  }
})


