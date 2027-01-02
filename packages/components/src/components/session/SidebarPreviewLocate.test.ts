import { configureClient, getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { peek } from "injeca"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent, h, ref } from "vue"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { previewUiPlugin } from "../../plugins/preview/plugin.ts"
import { router } from "../../router/index.ts"
import { previewSdkKey } from "../../sdk/index.ts"
import * as mermaidService from "../../plugins/mermaid/mermaid.ts"
import * as springScroll from "../../services/spring-scroll.ts"
import { previewKindFromMime, previewKindFromUri, resolvePreviewKind } from "../../services/preview.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { locatePreviewInMainView } from "../../stores/previews.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import ConversationEntry from "./ConversationEntry.vue"
import PreviewViewer from "./PreviewViewer.vue"
import SessionConversationPane from "./SessionConversationPane.vue"

let wrapper: VueWrapper | undefined
let uiShell: TestUiShellContext | undefined
const stores: ReturnType<typeof createPinia>[] = []
beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin] })
  await import("../../views/SessionView.vue")
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})
afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  for (const pinia of stores.splice(0)) disposePinia(pinia)
  await router.replace("/")
  localStorage.clear()
  vi.restoreAllMocks()
})

test.each([
  { kind: "mermaid", compact: true },
  { kind: "image", compact: true },
  { kind: "mermaid", compact: false },
  { kind: "image", compact: false },
] as const)("locating $kind in the current Session closes only the compact drawer (compact=$compact)", async ({ kind, compact }) => {
  localStorage.clear()
  vi.spyOn(window, "matchMedia").mockImplementation(query => Object.assign(new EventTarget(), {
    matches: query.includes("max-width") && compact,
    media: query,
  }) as MediaQueryList)
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue("<svg></svg>")
  await router.push("/sessions/30")
  const navigate = vi.spyOn(router, "push")
  const content = kind === "mermaid" ? "graph TD; A --> B" : "data:image/png;base64,AA=="
  const entry = document.createElement("div")
  entry.dataset.conversationEntry = "message-7"
  const original = document.createElement("div")
  original.dataset.preview = "0"
  original.dataset.previewMode = "inline"
  original.dataset.previewContent = content
  const scroll = vi.spyOn(springScroll, "springScrollIntoView")
  entry.appendChild(original)
  document.body.appendChild(entry)

  const pinia = createPinia()
  stores.push(pinia)
  const Harness = defineComponent({
    setup() {
      const layout = useLayoutStore()
      return () => (!compact || layout.detailsOpen) ? h(PreviewViewer, {
        kind, ...(kind === "mermaid" ? { text: content } : { content }), mode: "tab", source: { sessionId: "30", entryId: "message-7", itemId: "0" },
      }) : null
    },
  })
  wrapper = mount(Harness, {
    attachTo: document.body,
    global: { plugins: [pinia, i18n, router], stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } } },
  })
  await flushPromises()
  const layout = useLayoutStore(pinia)
  if (compact) layout.toggleDetails()
  await flushPromises()

  // Another retained machine may become the active Pinia before the click.
  const otherPinia = createPinia()
  stores.push(otherPinia)
  const otherLayout = useLayoutStore(otherPinia)
  if (compact) otherLayout.toggleDetails()
  setActivePinia(otherPinia)
  await wrapper.get('[data-preview-action="locate-message"]').trigger("click")
  await flushPromises()
  expect(navigate).not.toHaveBeenCalled()
  expect(scroll).toHaveBeenCalledWith(original)
  expect(layout.detailsOpen).toBe(false)
  expect(wrapper.find('[data-preview-mode="tab"]').exists()).toBe(!compact)
  expect(otherLayout.detailsOpen).toBe(compact)
})

test.each(["button", "Escape"] as const)("returning from a focused desktop image via %s restores the original conversation", async dismiss => {
  const pinia = createPinia()
  stores.push(pinia)
  await router.push("/sessions/30?entry=message-7")
  const request = { target: { kind: "machine", teamId: "team", machineId: "remote" }, sessionId: "30", uri: "photo.png" } as const
  const host = getClient()
  const readResource = vi.fn(() => new Promise<never>(() => {}))
  const client = { ...host, platform: "win32", files: { ...host.files, readResource } }
  const olderMessageLoaded = ref(false)
  wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: { readingId: "30", sessionId: "30", ready: true, showComposer: true, composerActive: true },
    slots: {
      default: () => [
        olderMessageLoaded.value && h(ConversationEntry, { id: "older-message" }),
        h(ConversationEntry, { id: "message-7" }, () => h(PreviewViewer, {
          kind: "image", content: "data:image/png;base64,AA==", mode: "inline",
          resourceRequest: dismiss === "button" ? request : undefined, source: { itemId: "photo" },
        })),
      ],
      composer: () => h("textarea", { "aria-label": "Message" }),
    },
    global: { plugins: [pinia, i18n, router], provide: { ...uiShell!.provide, [platformClientKey as symbol]: client } },
  })
  const composer = wrapper.get("textarea")
  await composer.setValue("Unsent draft")
  expect(await locatePreviewInMainView("older.png", { sessionId: "30", entryId: "older-message" })).toBe(false)
  await wrapper.get('[data-preview-mode="inline"] img').trigger("click")
  await flushPromises()
  const overlay = wrapper.get("[data-preview-focus-view]")
  olderMessageLoaded.value = true
  await flushPromises()
  const olderMessage = wrapper.get('[data-conversation-entry="older-message"]')
  const scroll = vi.spyOn(springScroll, "springScrollIntoView")
  expect(composer.element.closest('[aria-hidden="true"]')).not.toBeNull()
  const close = overlay.get('[data-preview-action="close-focus"]')
  expect(close.text()).toBe("Back to conversation")
  if (dismiss === "button") {
    expect(readResource).toHaveBeenCalledWith(request)
    expect(overlay.find("img").exists()).toBe(false)
    await close.trigger("click")
  } else {
    expect(overlay.find("img").exists()).toBe(true)
    await close.trigger("keydown", { key: "Escape" })
  }
  await expect.poll(() => wrapper!.find("[data-preview-focus-view]").exists()).toBe(false)
  expect(scroll).not.toHaveBeenCalledWith(olderMessage.element)
  expect(olderMessage.attributes("data-preview-located")).toBeUndefined()
  expect(router.currentRoute.value.fullPath).toBe("/sessions/30?entry=message-7")
  expect(composer.element.closest('[aria-hidden="true"]')).toBeNull()
  expect(composer.element.value).toBe("Unsent draft")
  composer.element.focus()
  expect(document.activeElement).toBe(composer.element)
})

test("ImagePreview registers toolbar actions and handles zoom/reset gestures, while audio and 3D models resolve their preview kinds", async () => {
  expect(previewKindFromMime("model/gltf-binary")).toBe("model")
  expect(previewKindFromUri("/workspace/part.stl")).toBe("model")
  expect(previewKindFromUri("/workspace/scene.glb")).toBe("model")
  expect(resolvePreviewKind("file:///workspace/mesh.obj")).toBe("model")
  expect(resolvePreviewKind("blob:http://localhost/1", "model")).toBe("model")

  const pinia = createPinia()
  stores.push(pinia)
  wrapper = mount(PreviewViewer, {
    attachTo: document.body,
    props: { kind: "image", content: "data:image/png;base64,AA==", mode: "inline" },
    global: {
      plugins: [pinia, i18n, router],
      stubs: {
        Teleport: { inheritAttrs: false, template: "<slot />" },
        TresCanvas: { template: '<div data-tres-canvas><slot /></div>' },
        OrbitControls: true,
      },
    },
  })
  await flushPromises()
  const stage = wrapper.get("[data-preview-stage]")
  await wrapper.get('[data-preview-action="zoom-in"]').trigger("click")
  expect(stage.attributes("style")).toContain("scale(1)")
  await expect.poll(() => stage.attributes("style"), { timeout: 2000 }).toContain("scale(1.25)")
  await wrapper.get('[data-preview-action="reset"]').trigger("click")
  await expect.poll(() => stage.attributes("style"), { timeout: 2000 }).toContain("translate(0px, 0px) scale(1)")
  expect(wrapper.find('[data-preview-action="color-picker"]').exists()).toBe(true)

  await wrapper.setProps({ kind: "audio", content: "data:audio/wav;base64,AA==" })
  await flushPromises()
  expect(wrapper.find('[data-preview-action="zoom-in"]').exists()).toBe(false)
  expect(wrapper.find('[data-preview-action="color-picker"]').exists()).toBe(false)
  expect(wrapper.find("audio").exists()).toBe(true)

  const asciiStl = btoa("solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid s")
  await wrapper.setProps({
    kind: "model",
    content: `data:model/stl;base64,${asciiStl}`,
    mimeType: "model/stl",
    title: "triangle.stl",
  })
  // ModelPreview lazily imports Tres/Three and their loaders; await that work
  // before asserting the mounted preview instead of timing cold imports.
  await vi.dynamicImportSettled()
  await flushPromises()
  expect(wrapper.find("[data-tres-canvas]").exists()).toBe(true)
  expect(wrapper.find('[data-preview-action="zoom-in"]').exists()).toBe(true)
  expect(wrapper.find('[data-preview-action="color-picker"]').exists()).toBe(true)
  expect(wrapper.attributes("data-preview-kind")).toBe("model")
})

test("picks colors via platform capturePage across previews, pins loupe on click, copies HEX, and hides when unavailable", async () => {
  const host = getClient()
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  const capturePage = vi.fn(async () => new Uint8Array([137, 80, 78, 71]))
  const closeBitmap = vi.fn()
  vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 100, height: 50, close: closeBitmap })))
  const drawImage = vi.fn()
  const getImageData = vi.fn((x: number, y: number, w: number, h: number) => {
    const data = new Uint8ClampedArray(w * h * 4)
    for (let row = 0; row < h; row++) {
      for (let col = 0; col < w; col++) {
        const i = (row * w + col) * 4
        data[i] = ((x + col) * 10) & 0xff
        data[i + 1] = ((y + row) * 20) & 0xff
        data[i + 2] = 0xf6
        data[i + 3] = 255
      }
    }
    return { data, width: w, height: h } as ImageData
  })
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => ({
    clearRect: vi.fn(),
    drawImage,
    getImageData,
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext)
  configureClient({ ...host, application: { restart: async () => {}, capturePage } })

  try {
    const pinia = createPinia()
    stores.push(pinia)
    await router.push("/sessions/30")
    wrapper = mount(PreviewViewer, {
      attachTo: document.body,
      props: { kind: "image", content: "data:image/png;base64,AA==", mode: "inline" },
      global: { plugins: [pinia, i18n, router], stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } } },
    })
    await flushPromises()

    const surface = wrapper.get("[data-preview-surface]").element
    vi.spyOn(surface, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 20, 200, 100))

    await wrapper.get('[data-preview-action="color-picker"]').trigger("click")
    await flushPromises()
    expect(capturePage).toHaveBeenCalledWith({ x: 10, y: 20, width: 200, height: 100 })
    expect(closeBitmap).toHaveBeenCalledTimes(1)

    await wrapper.get("[data-color-picker-overlay]").trigger("pointermove", { clientX: 50, clientY: 40 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-color-picker-hex")).toBe("#C8C8F6")
    expect(wrapper.findAll("[data-color-picker-grid] > span")).toHaveLength(49)
    const leftAt50 = Number.parseFloat((wrapper.get("[data-color-picker-loupe]").element as HTMLElement).style.left)
    await wrapper.get("[data-color-picker-overlay]").trigger("pointermove", { clientX: 190, clientY: 40 })
    const leftAt190 = Number.parseFloat((wrapper.get("[data-color-picker-loupe]").element as HTMLElement).style.left)
    expect(leftAt190).toBeGreaterThan(leftAt50)

    await wrapper.get("[data-color-picker-overlay]").trigger("click", { clientX: 70, clientY: 60 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-pinned")).toBe("true")
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-color-picker-hex")).toBe("#2C90F6")
    await wrapper.get("[data-color-picker-overlay]").trigger("pointermove", { clientX: 50, clientY: 40 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-color-picker-hex")).toBe("#2C90F6")

    await wrapper.get("[data-color-picker-copy]").trigger("click")
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith("#2C90F6")
    expect(wrapper.get("[data-color-picker-copy]").attributes("data-copied")).toBe("true")

    await wrapper.get("[data-color-picker-overlay]").trigger("click", { clientX: 90, clientY: 70 })
    expect(wrapper.find("[data-color-picker-loupe]").exists()).toBe(false)
    expect(router.currentRoute.value.query.preview).toBeUndefined()

    await wrapper.setProps({ kind: "video", content: "blob:http://localhost/clip.mp4" })
    await flushPromises()
    vi.spyOn(wrapper.get("[data-preview-surface]").element, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 160, 80))

    await wrapper.get('[data-preview-action="color-picker"]').trigger("click")
    await flushPromises()
    await wrapper.get("[data-color-picker-overlay]").trigger("pointerdown", { pointerType: "touch", clientX: 20, clientY: 10 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-color-picker-hex")).toBe("#7878F6")
    await wrapper.get("[data-color-picker-overlay]").trigger("pointerup", { pointerType: "touch", clientX: 20, clientY: 10 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-pinned")).toBe("true")
    await wrapper.get("[data-color-picker-overlay]").trigger("click", { clientX: 20, clientY: 10 })
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-pinned")).toBe("true")
    // A subsequent touch tap after pinning (even if no synthetic click followed a drag) closes on the first tap.
    await wrapper.get("[data-color-picker-overlay]").trigger("pointerdown", { pointerType: "touch", clientX: 40, clientY: 10 })
    await wrapper.get("[data-color-picker-overlay]").trigger("click", { clientX: 40, clientY: 10 })
    expect(wrapper.find("[data-color-picker-loupe]").exists()).toBe(false)
    expect(capturePage).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 160, height: 80 })

    wrapper.unmount()
    const pickScreenColor = vi.fn(async () => "#10b981")
    configureClient({ ...host, application: { restart: async () => {}, pickScreenColor } })
    wrapper = mount(PreviewViewer, {
      attachTo: document.body,
      props: { kind: "image", content: "data:image/png;base64,AA==", mode: "inline" },
      global: { plugins: [pinia, i18n, router], stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } } },
    })
    await flushPromises()
    await wrapper.get('[data-preview-action="color-picker"]').trigger("click")
    await flushPromises()
    expect(pickScreenColor).toHaveBeenCalledTimes(1)
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-color-picker-hex")).toBe("#10B981")
    expect(wrapper.get("[data-color-picker-loupe]").attributes("data-pinned")).toBe("true")
    expect(wrapper.find("[data-color-picker-grid]").exists()).toBe(false)

    wrapper.unmount()
    configureClient({ ...host, application: undefined })
    wrapper = mount(PreviewViewer, {
      attachTo: document.body,
      props: { kind: "image", content: "data:image/png;base64,AA==", mode: "inline" },
      global: { plugins: [pinia, i18n, router], stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } } },
    })
    await flushPromises()
    expect(wrapper.find('[data-preview-action="color-picker"]').exists()).toBe(false)
  } finally {
    configureClient(host)
    vi.unstubAllGlobals()
  }
})

test("inline PreviewViewer inherits entryId from ConversationEntry and uses explicit itemId without DOM scraping", async () => {
  const pinia = createPinia()
  stores.push(pinia)
  await router.push("/sessions/30")
  vi.spyOn(mermaidService, "renderMermaidDiagram").mockResolvedValue("<svg></svg>")
  const Harness = defineComponent({
    setup: () => () => h(ConversationEntry, { id: "entry-9" }, () => h(PreviewViewer, {
      kind: "mermaid",
      text: "graph TD; A --> B",
      mode: "inline",
      source: { itemId: "mermaid-0" },
    })),
  })
  const previewSdk = peek(uiShell!.uiShell.container, previewSdkKey)
  if (previewSdk.kind !== "resolved") throw new Error("Expected previewSdkKey")
  const openPreviewSpy = vi.spyOn(previewSdk.value, "openPreview")
  wrapper = mount(Harness, {
    attachTo: document.body,
    global: { plugins: [pinia, i18n, router], provide: { ...uiShell!.provide } },
  })
  await flushPromises()
  expect(wrapper.get('[data-preview="mermaid-0"]').attributes("data-preview-kind")).toBe("mermaid")
  await wrapper.get('[data-preview-action="show-in-right-tab"]').trigger("click")
  expect(openPreviewSpy).toHaveBeenCalledWith(
    expect.objectContaining({
      kind: "mermaid",
      text: "graph TD; A --> B",
      source: { sessionId: "30", entryId: "entry-9", itemId: "mermaid-0" },
    }),
    expect.anything(),
  )
})

test("image and video previews fill container width with inline max height, rotate in 90-degree steps, and toggle fullscreen", async () => {
  const pinia = createPinia()
  stores.push(pinia)
  wrapper = mount(PreviewViewer, {
    attachTo: document.body,
    props: { kind: "image", content: "data:image/png;base64,AA==", mode: "inline" },
    global: { plugins: [pinia, i18n, router], stubs: { Teleport: { inheritAttrs: false, template: "<slot />" } } },
  })
  await flushPromises()

  const img = wrapper.get("img")
  expect(img.classes()).toEqual(expect.arrayContaining(["block", "w-full", "max-h-96"]))
  await wrapper.get('[data-preview-action="rotate-right"]').trigger("click")
  expect(img.attributes("data-media-rotation")).toBe("90")
  expect(img.attributes("style")).toContain("rotate(90deg)")
  await wrapper.get('[data-preview-action="rotate-left"]').trigger("click")
  await wrapper.get('[data-preview-action="rotate-left"]').trigger("click")
  expect(img.attributes("data-media-rotation")).toBe("270")
  await wrapper.get('[data-preview-action="reset"]').trigger("click")
  expect(img.attributes("data-media-rotation")).toBe("0")

  // Native fullscreen and fallback overlay
  let fullscreenEl: Element | null = null
  const origFsEl = Object.getOwnPropertyDescriptor(document, "fullscreenElement")
  const origFsEnabled = Object.getOwnPropertyDescriptor(document, "fullscreenEnabled")
  const origExit = Object.getOwnPropertyDescriptor(document, "exitFullscreen")
  const request = vi.fn(async () => { fullscreenEl = wrapper!.element; document.dispatchEvent(new Event("fullscreenchange")) })
  const exit = vi.fn(async () => { fullscreenEl = null; document.dispatchEvent(new Event("fullscreenchange")) })
  Object.defineProperty(wrapper.element, "requestFullscreen", { configurable: true, value: request })
  Object.defineProperty(document, "fullscreenElement", { configurable: true, get: () => fullscreenEl })
  Object.defineProperty(document, "fullscreenEnabled", { configurable: true, get: () => true })
  Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit })
  try {
    await wrapper.get('[data-preview-action="fullscreen"]').trigger("click")
    await flushPromises()
    expect(request).toHaveBeenCalledOnce()
    expect(wrapper.attributes("data-preview-fullscreen")).toBe("true")
    expect(wrapper.find('[data-preview-action="focus"]').exists()).toBe(false)
    expect(img.classes()).not.toContain("max-h-96")

    await wrapper.get('[data-preview-action="fullscreen"]').trigger("click")
    await flushPromises()
    expect(exit).toHaveBeenCalledOnce()
    expect(wrapper.attributes("data-preview-fullscreen")).toBeUndefined()

    request.mockRejectedValueOnce(new Error("Denied"))
    await wrapper.get('[data-preview-action="fullscreen"]').trigger("click")
    await flushPromises()
    expect(wrapper.classes()).toEqual(expect.arrayContaining(["fixed", "inset-0"]))
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    await flushPromises()
    expect(wrapper.attributes("data-preview-fullscreen")).toBeUndefined()

    await wrapper.setProps({ kind: "video", content: "blob:http://localhost/clip.mp4" })
    await flushPromises()
    const video = wrapper.get("video")
    expect(video.classes()).toEqual(expect.arrayContaining(["block", "w-full", "max-h-96"]))
    await wrapper.get('[data-preview-action="rotate-right"]').trigger("click")
    expect(video.attributes("data-media-rotation")).toBe("90")
    expect(video.attributes("style")).toContain("rotate(90deg)")
    expect(wrapper.find('[data-preview-action="fullscreen"]').exists()).toBe(true)

    await wrapper.setProps({ kind: "audio", content: "data:audio/wav;base64,AA==" })
    await flushPromises()
    expect(wrapper.find('[data-preview-action="fullscreen"]').exists()).toBe(false)
  } finally {
    if (origFsEl) Object.defineProperty(document, "fullscreenElement", origFsEl)
    else Reflect.deleteProperty(document, "fullscreenElement")
    if (origFsEnabled) Object.defineProperty(document, "fullscreenEnabled", origFsEnabled)
    else Reflect.deleteProperty(document, "fullscreenEnabled")
    if (origExit) Object.defineProperty(document, "exitFullscreen", origExit)
    else Reflect.deleteProperty(document, "exitFullscreen")
  }
})
