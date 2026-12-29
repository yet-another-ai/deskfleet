import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import { hoveredCommentId, pendingCommentLocate, pulsedCommentId } from "../../composables/useInlineComments.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { mermaidUiPlugin } from "../../plugins/mermaid/plugin.ts"
import { previewUiPlugin } from "../../plugins/preview/plugin.ts"
import { router } from "../../router/index.ts"
import { buildPromptContent, workspacePromptAttachments, type ComposerAttachment } from "../../services/composer-attachments.ts"
import { commentThreadsToBlocks } from "../../services/inline-comments.ts"
import { instantiateMermaidSvg } from "../../plugins/mermaid/mermaid-svg.ts"
import * as mermaidService from "../../plugins/mermaid/mermaid.ts"
import { resolvePreviewCommentKind, resolvePreviewFormat } from "../../services/preview.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { LOCAL_INLINE_COMMENTS_STORAGE_KEY, useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import SessionComposer from "../composer/SessionComposer.vue"
import PreviewViewer from "./PreviewViewer.vue"

let wrapper: VueWrapper | null = null, composer: VueWrapper | null = null, host: HTMLElement | null = null
let uiShell: TestUiShellContext | undefined

beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin, mermaidUiPlugin] })
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})

afterEach(() => {
  wrapper?.unmount(); composer?.unmount(); host?.remove()
  wrapper = composer = host = null
  hoveredCommentId.value = pulsedCommentId.value = pendingCommentLocate.value = null
  localStorage.removeItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)
  vi.restoreAllMocks(); vi.useRealTimers()
})

const mockRect = (el: Element, left: number, top: number, width: number, height: number) =>
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({ x: left, y: top, left, top, width, height, right: left + width, bottom: top + height, toJSON: () => ({}) } as DOMRect)

async function drag(el: Element, x1: number, y1: number, x2: number, y2: number) {
  el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0, clientX: x1, clientY: y1 }))
  document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, button: 0, clientX: x2, clientY: y2 }))
  await vi.advanceTimersByTimeAsync(20)
  document.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, button: 0, clientX: x2, clientY: y2 }))
  await flushPromises()
}

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  host = document.createElement("div")
  host.innerHTML = "<textarea data-composer-input></textarea><div data-mount></div>"
  document.body.appendChild(host)
  return { pinia, store: useAgentSessionsStore(pinia), textarea: host.querySelector<HTMLTextAreaElement>("[data-composer-input]")!, target: host.querySelector<HTMLElement>("[data-mount]")! }
}

test("a standalone Web window renders source and image previews without selecting a machine", async () => {
  const { locale, settings } = getClient()
  wrapper = mount(PreviewViewer, {
    props: { mode: "focus", kind: "source", filename: "notes.txt", text: "Preview contents" },
    global: {
      plugins: [createPinia(), i18n, router],
      provide: { ...uiShell!.provide, [platformClientKey as symbol]: { platform: "web", locale, settings } },
    },
  })
  expect(wrapper.get("pre code").text()).toBe("Preview contents")
  expect(wrapper.find("[data-source-line-select]").exists()).toBe(false)
  const content = "data:image/svg+xml,%3Csvg%20xmlns='http://www.w3.org/2000/svg'/%3E"
  await wrapper.setProps({ kind: "image", filename: "image.svg", text: undefined, content })
  expect(wrapper.get("img").attributes("src")).toBe(content)
})

test("format registry enables matching comment kinds per surface and 0.5s hold ring gates panning", async () => {
  const svg = resolvePreviewFormat("diagram.svg"), mmd = resolvePreviewFormat("flow.mmd"), md = resolvePreviewFormat("README.md")
  expect([resolvePreviewCommentKind(svg, "image", "tab"), resolvePreviewCommentKind(svg, "source", "tab"), resolvePreviewCommentKind(mmd, "mermaid", "tab"), resolvePreviewCommentKind(md, "markdown", "tab")]).toEqual(["region", "lines", "region", "blocks"])
  expect(resolvePreviewCommentKind(svg, "image", "inline")).toBeUndefined()

  vi.useFakeTimers()
  const { pinia, target } = setup()
  wrapper = mount(PreviewViewer, { attachTo: target, props: { kind: "image", content: "data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'/>", mimeType: "image/svg+xml", mode: "inline", source: { sessionId: "s1", itemId: "i1" } }, global: { plugins: [pinia, i18n, router] } })
  await flushPromises()
  const canvas = wrapper.get("[data-preview-canvas]"), stage = wrapper.get("[data-preview-stage]")
  mockRect(canvas.element, 10, 20, 300, 200)

  await canvas.trigger("pointerdown", { button: 0, pointerId: 1, clientX: 50, clientY: 60 })
  await canvas.trigger("pointermove", { pointerId: 1, clientX: 90, clientY: 100 })
  await vi.advanceTimersByTimeAsync(600)
  expect(stage.attributes("style")).toContain("translate(0px, 0px)")
  await canvas.trigger("pointerup", { pointerId: 1 })

  await canvas.trigger("pointerdown", { button: 0, pointerId: 2, clientX: 60, clientY: 70 })
  await vi.advanceTimersByTimeAsync(200)
  expect(wrapper.get("[data-pan-hold-ring]").attributes("style")).toContain("left: 50px; top: 50px")
  await vi.advanceTimersByTimeAsync(350)
  await canvas.trigger("pointermove", { pointerId: 2, clientX: 110, clientY: 100 })
  expect(stage.attributes("style")).toContain("translate(50px, 30px)")
  await canvas.trigger("pointerup", { pointerId: 2 })
})

test("Markdown preview creates independent inline comment threads, syncs with Composer, and submits without losing comments", async () => {
  const { pinia, store, textarea, target } = setup()
  const inlineComments = useInlineCommentsStore(pinia)
  await router.push("/sessions/s2")
  const markdown = "# Title\n\nShip the thing.\n\nSecond paragraph.\n"
  wrapper = mount(PreviewViewer, {
    attachTo: target,
    props: {
      text: markdown,
      mimeType: "text/markdown",
      filename: "plan.md",
      basePath: "/workspace/plan.md",
      mode: "tab",
      source: { sessionId: "s2", itemId: "plan.md" },
    },
    global: { plugins: [pinia, i18n, router] },
  })
  await flushPromises()
  await vi.waitFor(() => expect(wrapper!.findAll("[data-markdown-block-comment]").length).toBe(3))

  // Click block 2 ("Second paragraph.") -> opens inline composer in place without focusing bottom composer
  await wrapper.findAll("[data-markdown-block-comment]")[2]!.trigger("click")
  await flushPromises()
  const lowerInput = wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]")
  expect(document.activeElement).toBe(lowerInput.element)
  expect(document.activeElement).not.toBe(textarea)
  await lowerInput.setValue("Expand rollout details")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()

  // Add a second comment on block 1 above it -> both threads stay visible with their own bodies intact
  await wrapper.findAll("[data-markdown-block-comment]")[1]!.trigger("click")
  await flushPromises()
  const upperInput = wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]")
  await upperInput.setValue("Rename this heading")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()

  expect(wrapper.findAll("[data-inline-comment-thread]")).toHaveLength(2)
  const railToggle = wrapper.get('[data-preview-action="comments-rail"]')
  expect(railToggle.attributes("aria-pressed")).toBe("true")
  await railToggle.trigger("click")
  expect(wrapper.find("[data-inline-comment-rail]").exists()).toBe(false)
  await railToggle.trigger("click")
  expect(wrapper.find("[data-inline-comment-rail]").exists()).toBe(true)
  const pending = inlineComments.pendingThreads("s2")
  expect(pending).toHaveLength(2)
  expect(pending.map(item => [item.label, item.messages[0]?.body])).toEqual([
    ["plan.md · L5", "Expand rollout details"],
    ["plan.md · L3", "Rename this heading"],
  ])
  expect(commentThreadsToBlocks(pending)).toEqual([
    {
      type: "resource",
      resource: {
        uri: "deskfleet://comment/blocks/plan.md%20%C2%B7%20L5",
        mimeType: "text/plain",
        text: "@@ /workspace/plan.md (L5) @@\nSecond paragraph.\n\nComment:\nExpand rollout details",
      },
    },
    {
      type: "resource",
      resource: {
        uri: "deskfleet://comment/blocks/plan.md%20%C2%B7%20L3",
        mimeType: "text/plain",
        text: "@@ /workspace/plan.md (L3) @@\nShip the thing.\n\nComment:\nRename this heading",
      },
    },
  ])

  // Composer renders pending comment chips, expands payload, locates back to the preview, and enables sending
  composer = mount(SessionComposer, {
    attachTo: target,
    props: { location: null, hosted: { sessionId: "s2" }, attachments: store.draftAttachments["s2"] ?? [] },
    global: { plugins: [pinia, i18n, router] },
  })
  await flushPromises()
  expect(composer.findAll("[data-inline-comment-chip]")).toHaveLength(2)
  await composer.findAll("[data-inline-comment-chip-expand]")[0]!.trigger("click")
  expect(composer.get("[data-inline-comment-chip-payload]").text()).toContain("Expand rollout details")
  await composer.findAll("[data-inline-comment-locate]")[1]!.trigger("click")
  await flushPromises()
  expect(wrapper.get(`[data-thread-id="${pending[1]!.id}"]`).attributes("data-thread-active")).toBe("true")
  const backdrops = wrapper.findAll("[data-markdown-block-backdrop]")
  expect(backdrops[1]!.attributes("data-block-highlighted")).toBe("active")
  expect(backdrops[2]!.attributes("data-block-highlighted")).toBe("selected")
})

test("inline Markdown documents open block comment threads without opening a tab and discard empty drafts on Escape", async () => {
  const { pinia, target } = setup()
  const inlineComments = useInlineCommentsStore(pinia)
  await router.push("/sessions/s2")
  const markdown = "# Plan\n\nShip it.\n\nSecond paragraph.\n"
  wrapper = mount(PreviewViewer, {
    attachTo: target,
    props: {
      text: markdown,
      mimeType: "text/markdown",
      filename: "plan.md",
      basePath: "/workspace/plan.md",
      mode: "inline",
      source: { sessionId: "s2", itemId: "markdown-0" },
    },
    global: { plugins: [pinia, i18n, router] },
  })
  await flushPromises()
  await vi.waitFor(() => expect(wrapper!.findAll("[data-markdown-block-comment]").length).toBe(3))

  await wrapper.findAll("[data-markdown-block-comment]")[1]!.trigger("click")
  await flushPromises()
  const input = wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]")
  await input.trigger("keydown", { key: "Escape" })
  await flushPromises()
  expect(inlineComments.threadsForSession("s2")).toHaveLength(0)

  await wrapper.findAll("[data-markdown-block-comment]")[1]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Looks solid")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()

  const thread = inlineComments.pendingThreads("s2")[0]!
  expect(thread.label).toBe("plan.md · L3")
  expect(thread.quote).toBe("@@ /workspace/plan.md (L3) @@\nShip it.")
  expect(thread.messages[0]?.body).toBe("Looks solid")
  expect(thread.anchor).toMatchObject({ kind: "blocks", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 })
})

test("inline Markdown source selects whole blocks as foundation threads instead of silent composer chips", async () => {
  const { pinia, store, target } = setup()
  const inlineComments = useInlineCommentsStore(pinia)
  await router.push("/sessions/s2")
  const markdown = "# Plan\n\nShip it now.\nWith details.\n"
  wrapper = mount(PreviewViewer, {
    attachTo: target,
    props: {
      text: markdown,
      mimeType: "text/markdown",
      filename: "plan.md",
      basePath: "/workspace/plan.md",
      mode: "inline",
      source: { sessionId: "s2", itemId: "markdown-0" },
    },
    global: { plugins: [pinia, i18n, router] },
  })
  await flushPromises()
  await wrapper.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()

  const lines = wrapper.findAll("[data-source-line-select]")
  expect(lines).toHaveLength(4)
  await lines[2]!.trigger("click")
  await flushPromises()

  expect(store.draftAttachments["s2"] ?? []).toHaveLength(0)
  const thread = inlineComments.threadsForSession("s2")[0]!
  expect(thread.label).toBe("plan.md · L3-L4")
  expect(thread.quote).toBe("@@ /workspace/plan.md (L3-L4) @@\nShip it now.\nWith details.")
  expect(thread.anchor).toMatchObject({ kind: "blocks", startIndex: 1, endIndex: 1, startLine: 3, endLine: 4 })
  expect(wrapper.find("[data-inline-comment-rail]").exists()).toBe(true)
})

test("SVG, Mermaid, and Source comments extract filePath + elements, expand pre-send payload, and bidirectionally zoom-locate", async () => {
  vi.useFakeTimers()
  const { pinia, store, textarea, target } = setup()
  await router.push("/sessions/s2")
  const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({ drawImage: vi.fn() })) as unknown as typeof HTMLCanvasElement.prototype.getContext)
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==")

  const svgText = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100">\n  <g transform="translate(15, 15)"><path id="cta-icon" d="M0,0 C20,0 20,25 0,25 Z"/></g>\n  <text x="20" y="55">Sign in</text>\n  <g transform="translate(160, 70)"><circle id="far-badge" cx="10" cy="10" r="8"/></g>\n</svg>`
  wrapper = mount(PreviewViewer, { attachTo: target, props: { content: `data:image/svg+xml;utf8,${encodeURIComponent(svgText)}`, text: svgText, mimeType: "image/svg+xml", filename: "login.svg", basePath: "/workspace/app/login.svg", mode: "tab", source: { sessionId: "s2", itemId: "login.svg" } }, global: { plugins: [pinia, i18n, router] } })
  await flushPromises()

  const bindRects = () => {
    mockRect(wrapper!.get("[data-preview-canvas]").element, 0, 0, 400, 200)
    mockRect(wrapper!.get("[data-preview-stage]").element, 0, 0, 400, 200)
    mockRect(wrapper!.get("img").element, 100, 50, 200, 100)
  }
  Object.defineProperties(wrapper.get("img").element, { naturalWidth: { value: 200, configurable: true }, naturalHeight: { value: 100, configurable: true } })
  bindRects()

  // Region selection stays off until the toolbar comment-mode toggle is turned on
  const commentToggle = () => wrapper!.get('[data-preview-action="comment-mode"]')
  expect(commentToggle().attributes("aria-pressed")).toBe("false")
  expect(wrapper.get("[data-preview-canvas]").classes()).toContain("cursor-grab")
  await drag(wrapper.get("[data-preview-canvas]").element, 100, 50, 150, 100)
  expect(store.draftAttachments["s2"] ?? []).toHaveLength(0)

  // Enable comment mode: stays active after a selection, mutually excludes color picker, and exits on Escape
  await wrapper.get('[data-preview-action="color-picker"]').trigger("click")
  expect(wrapper.get('[data-preview-action="color-picker"]').attributes("aria-pressed")).toBe("true")
  await commentToggle().trigger("click")
  expect(commentToggle().attributes("aria-pressed")).toBe("true")
  expect(wrapper.get('[data-preview-action="color-picker"]').attributes("aria-pressed")).toBe("false")
  expect(wrapper.get("[data-preview-canvas]").classes()).toContain("cursor-crosshair")

  await drag(wrapper.get("[data-preview-canvas]").element, 100, 50, 150, 100)
  expect(commentToggle().attributes("aria-pressed")).toBe("true")

  // Escape exits comment mode while keeping committed region badges visible and clickable
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
  await flushPromises()
  expect(commentToggle().attributes("aria-pressed")).toBe("false")
  expect(wrapper.findAll("[data-comment-region]")).toHaveLength(1)

  const first = store.draftAttachments["s2"]![0] as Extract<ComposerAttachment, { kind: "pasted_text" }>
  expect(first.text).toContain("@@ /workspace/app/login.svg (svg region:")
  expect(first.text).toContain('<path#cta-icon d="M0,0 C20,0 20,25 0,25 Z">')
  expect(first.text).toContain('<text x="20" y="55"> "Sign in"')
  expect(first.text).not.toContain("far-badge")
  expect(await buildPromptContent({ draft: "Check", attachments: [first], sessionId: "s2" })).toHaveLength(3)
  expect(workspacePromptAttachments([first])).toHaveLength(2)

  // Switch to Source: region toggle hides, raw pre code text is preserved, and gutter remains always clickable
  await wrapper.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()
  expect(wrapper.find('[data-preview-action="comment-mode"]').exists()).toBe(false)
  expect(wrapper.get("pre code").element.textContent).toBe(svgText)
  const inlineComments = useInlineCommentsStore(pinia)
  const lines = wrapper.findAll("[data-source-line-select]")
  await lines[1]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Tighten transform")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  await lines[3]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Drop far badge")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  expect(store.draftAttachments["s2"]).toHaveLength(1)
  expect(inlineComments.pendingThreads("s2").map(thread => thread.label)).toEqual(["login.svg · L2", "login.svg · L4"])
  expect(wrapper.get("pre [data-line='2']").classes()).toEqual(expect.arrayContaining(["block", "bg-ui-accent/15"]))
  expect(inlineComments.pendingThreads("s2")[0]?.quote).toContain("@@ /workspace/app/login.svg (L2) @@")

  // Mount Composer: region attachment + foundation source threads share the composer surface
  composer = mount(SessionComposer, { attachTo: target, props: { location: null, hosted: { sessionId: "s2" }, attachments: store.draftAttachments["s2"]! }, global: { plugins: [pinia, i18n, router] } })
  expect(composer.get("[data-comment-region-badge]").text()).toBe("#1")
  await composer.findAll("[data-attachment-expand]")[0]!.trigger("click")
  expect(composer.get("[data-attachment-payload-text]").text()).toContain("path#cta-icon")
  expect(composer.findAll("[data-inline-comment-chip]")).toHaveLength(2)

  await composer.findAll("[data-comment-locate]")[0]!.trigger("click")
  await flushPromises()
  bindRects()
  await wrapper.get("img").trigger("load")
  await vi.advanceTimersByTimeAsync(800)
  expect(router.currentRoute.value.query.preview).toBeUndefined()
  expect(Number(/scale\(([\d.]+)\)/u.exec(wrapper.get("[data-preview-stage]").attributes("style") ?? "")?.[1])).toBeCloseTo(1.8, 1)

  textarea.blur()
  await wrapper.get("[data-region-locate]").trigger("click")
  await flushPromises()
  expect(composer.findAll("[data-attachment-id]")[0]!.attributes("data-comment-active")).toBe("true")
  expect(document.activeElement).toBe(textarea)

  scrollSpy.mockClear()
  await composer.findAll("[data-inline-comment-locate]")[0]!.trigger("click")
  await flushPromises()
  expect(scrollSpy).toHaveBeenCalled()

  // Mermaid DOM node extraction strips internal namespace prefix
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue(instantiateMermaidSvg(`<svg xmlns="http://www.w3.org/2000/svg" id="root" viewBox="0 0 300 120"><g class="node" id="flowchart-PV-0"><text>PreviewViewer</text></g><g class="node" id="flowchart-TB-1"><text>PreviewToolbar</text></g></svg>`, "deskfleet-mermaid-source-3"))
  wrapper.unmount()
  wrapper = mount(PreviewViewer, { attachTo: target, props: { kind: "mermaid", text: "flowchart LR\n  PV --> TB", filename: "arch.mmd", mode: "tab", source: { sessionId: "s3", itemId: "arch.mmd" } }, global: { plugins: [pinia, i18n, router] } })
  await flushPromises()
  mockRect(wrapper.get("[data-mermaid-canvas]").element, 0, 0, 300, 120)
  mockRect(wrapper.get("[data-mermaid-stage]").element, 0, 0, 300, 120)
  mockRect(wrapper.get("[data-mermaid-content] > svg").element, 0, 0, 300, 120)
  const nodes = wrapper.findAll("[data-mermaid-content] .node")
  mockRect(nodes[0]!.element, 10, 10, 90, 40); mockRect(nodes[1]!.element, 180, 60, 90, 40)
  await drag(wrapper.get("[data-mermaid-canvas]").element, 5, 5, 110, 55)
  expect(store.draftAttachments["s3"] ?? []).toHaveLength(0)
  await wrapper.get('[data-preview-action="comment-mode"]').trigger("click")
  await drag(wrapper.get("[data-mermaid-canvas]").element, 5, 5, 110, 55)
  expect((store.draftAttachments["s3"]![0] as Extract<ComposerAttachment, { kind: "pasted_text" }>).text).toContain('node PV: "PreviewViewer"')
})
