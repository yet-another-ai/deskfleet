import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { expect, test, vi } from "vitest"
import { defineComponent, h, inject, nextTick, shallowRef } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { textPageSize } from "../../composables/useConversationText.ts"
import { transcriptNavigationKey } from "../../composables/useConversationViewport.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { useConversationReadingStore } from "../../stores/conversation-reading.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import { closeFocusedPreview, pendingPreviewLocate, performPreviewLocateDom } from "../../stores/previews.ts"
import AgentMarkdown from "./AgentMarkdown.vue"
import SessionConversationPane from "./SessionConversationPane.vue"

test.each([["darwin", "pl-20"], ["win32", "pl-2"]] as const)("focus overlay toolbars follow the sidebar on %s", async (platform, closedInset) => {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", component: SessionConversationPane }] })
  await router.push({ path: "/sessions/30", query: { preview: "diagram.png", previewKind: "image" } })
  const pinia = createPinia()
  const layout = useLayoutStore(pinia)
  layout.sidebarOpen = true
  const wrapper = mount(SessionConversationPane, {
    props: { readingId: "30", sessionId: "30" },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: { ...getClient(), platform } },
      stubs: { PreviewViewer: true, ReadingSpotlight: true, WindowToolbar: true },
    },
  })
  const expectInset = (inset: string) => {
    expect(wrapper.get("[data-preview-focus-view] .app-drag").classes()).toContain(inset)
  }
  try {
    expectInset("pl-2")
    layout.sidebarOpen = false
    await nextTick()
    expectInset(closedInset)
    layout.sidebarOpen = true
    await nextTick()
    expectInset("pl-2")

    const previousHash = window.location.hash
    window.location.hash = "#/sessions/30?window=chromeless"
    const chromelessPinia = createPinia()
    const chromelessWrapper = mount(SessionConversationPane, {
      props: { readingId: "30", sessionId: "30" },
      global: {
        plugins: [chromelessPinia, router, i18n],
        provide: { [platformClientKey as symbol]: { ...getClient(), platform } },
        stubs: { PreviewViewer: true, ReadingSpotlight: true, WindowToolbar: true },
      },
    })
    try {
      expect(chromelessWrapper.get("[data-preview-focus-view] .app-drag").classes()).toContain(closedInset)
    } finally {
      chromelessWrapper.unmount()
      disposePinia(chromelessPinia)
      window.location.hash = previousHash
    }
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test("restores the saved history position when its transcript becomes available", async () => {
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
  await router.push("/")
  useConversationReadingStore(pinia).session("30").scroll = { top: 1250, bottom: false }
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollTo").mockImplementation(() => {})
  const wrapper = mount(SessionConversationPane, {
    props: { readingId: "30", loading: true },
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
  })
  try {
    await nextTick()
    expect(scroll).not.toHaveBeenCalledWith({ top: 1250 })
    await wrapper.setProps({ loading: false, ready: true })
    expect(scroll).toHaveBeenCalledWith({ top: 1250 })
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test.each(["saved offset", "saved anchor", "following bottom", "located message", "reader scrolled"])(
  "resolves deferred reading state when entering a conversation with a pending preview locate (%s)", async scenario => {
    const pinia = createPinia()
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
    await router.push("/")
    const bottom = scenario === "following bottom"
    const anchor = scenario === "saved anchor" ? { row: "saved-row", offset: 24 } : undefined
    useConversationReadingStore(pinia).session("30").scroll = { top: 1250, bottom, anchor }
    pendingPreviewLocate.value = { id: 1, sessionId: "30", entryId: "old-message", content: "photo.png" }
    const reveal = vi.fn(async () => true)
    const Transcript = defineComponent({
      setup() {
        inject(transcriptNavigationKey)!.value = { rows: shallowRef([]), reveal, takeVirtualTop: () => undefined }
        return () => h("div", { "data-conversation-row": "saved-row" })
      },
    })
    const initialSession = anchor ? "previous" : "30"
    const wrapper = mount(SessionConversationPane, {
      attachTo: document.body,
      props: { readingId: initialSession, sessionId: initialSession, loading: true },
      slots: anchor ? { default: Transcript } : {},
      global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
    })
    try {
      const root = wrapper.get<HTMLElement>("[data-session-scroll-viewport]")
      Object.defineProperties(root.element, { scrollHeight: { value: 2300 }, clientHeight: { value: 500 } })
      const scroll = vi.spyOn(root.element, "scrollTo")
      await wrapper.setProps({ readingId: "30", sessionId: "30", loading: false, ready: true })
      expect(scroll).not.toHaveBeenCalled()
      if (scenario === "located message") {
        const target = document.createElement("div")
        target.dataset.conversationEntry = "old-message"
        root.element.appendChild(target)
        expect(performPreviewLocateDom()).toBe(true)
      } else {
        if (scenario === "reader scrolled") {
          root.element.scrollTop = 320
          await root.trigger("scroll")
        }
        await closeFocusedPreview()
      }
      await flushPromises()
      if (scenario === "saved offset" || bottom) {
        expect(scroll).toHaveBeenCalledWith({ top: bottom ? 2300 : 1250 })
      } else expect(scroll).not.toHaveBeenCalledWith({ top: 1250 })
      if (anchor) expect(reveal).toHaveBeenCalledExactlyOnceWith(anchor.row, expect.any(Function))
      expect(wrapper.find("[data-scroll-to-bottom]").exists()).toBe(!bottom)
    } finally {
      wrapper.unmount()
      pendingPreviewLocate.value = null
      disposePinia(pinia)
    }
  },
)

test.each([
  ["none", 0], ["none", 12],
  ["before", 0], ["before", 12],
  ["after", 0], ["after", 12],
] as const)("bottom restore with virtual adjustment %s and %i px of reader input", async (adjustment, moved) => {
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
  await router.push("/")
  useConversationReadingStore(pinia).session("30").scroll = { top: 5244, bottom: true }
  const takeVirtualTop = vi.fn<() => number | undefined>()
  const Transcript = defineComponent({
    setup() {
      inject(transcriptNavigationKey)!.value = {
        rows: shallowRef([]), reveal: vi.fn(), settlePage: vi.fn(), takeVirtualTop,
      }
      return () => null
    },
  })
  const wrapper = mount(SessionConversationPane, {
    props: { readingId: "30", loading: true },
    slots: adjustment === "none" ? {} : { default: Transcript },
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
  })
  try {
    const root = wrapper.get<HTMLElement>("[data-session-scroll-viewport]")
    let height = 633
    Object.defineProperties(root.element, { scrollHeight: { get: () => height }, clientHeight: { value: 600 } })
    vi.spyOn(root.element, "scrollTo").mockImplementation(() => { root.element.scrollTop = height - 600 })
    function adjust(top: number) {
      root.element.scrollTop = top
      takeVirtualTop.mockReturnValueOnce(top)
    }
    if (adjustment === "before") adjust(21)
    await wrapper.setProps({ loading: false, ready: true })
    expect(root.element.scrollTop).toBe(33)
    // Chrome can coalesce both writes. A 12 px gesture lands exactly on
    // the older offset, which must no longer count as a layout adjustment.
    height = 5844
    if (adjustment === "after") adjust(45)
    const top = root.element.scrollTop - moved
    root.element.scrollTop = top
    await root.trigger("scroll")
    expect(root.element.scrollTop).toBe(moved ? top : 5244)
    expect(wrapper.find("[data-scroll-to-bottom]").exists()).toBe(!!moved)
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test.each(["grow", "clamp"])("a reader who scrolled up stays detached through a resize (%s) and new revision", async change => {
  let resizeTranscript!: () => void
  const NativeResizeObserver = window.ResizeObserver
  vi.spyOn(window, "ResizeObserver").mockImplementation(class extends NativeResizeObserver {
    constructor(callback: ResizeObserverCallback) {
      super(callback)
      this.observe = element => {
        if (element.firstElementChild?.hasAttribute("data-transcript-fixture")) {
          resizeTranscript = () => callback([], this)
        }
      }
    }
  })
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
  await router.push("/")
  const wrapper = mount(SessionConversationPane, {
    props: { readingId: "30", ready: true },
    slots: { default: "<div data-transcript-fixture />" },
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
  })
  try {
    await nextTick()
    const viewport = wrapper.get<HTMLElement>("[data-session-scroll-viewport]")
    let height = 1600
    Object.defineProperties(viewport.element, {
      scrollHeight: { get: () => height },
      clientHeight: { value: 400 },
      scrollTop: { value: 1200, writable: true },
    })
    const scroll = vi.spyOn(viewport.element, "scrollTo").mockImplementation(() => {})
    await viewport.trigger("scroll")
    viewport.element.scrollTop -= 12
    await viewport.trigger("scroll")
    if (change === "clamp") {
      // A shorter transcript pushes scrollTop up to its new maximum.
      height -= 300
      viewport.element.scrollTop = height - viewport.element.clientHeight
      await viewport.trigger("scroll")
      expect(wrapper.find("[data-scroll-to-bottom]").exists()).toBe(true)
    }
    height += 300
    resizeTranscript()
    await wrapper.setProps({ revision: 1 })
    expect(scroll).not.toHaveBeenCalled()
    expect(wrapper.find("[data-scroll-to-bottom]").exists()).toBe(true)

    viewport.element.scrollTop = height - viewport.element.clientHeight
    await viewport.trigger("scroll")
    height += 100
    resizeTranscript()
    expect(scroll).toHaveBeenCalledExactlyOnceWith({ top: height })
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test("provides conversation text paging and Markdown block windowing without mounting AgentConversation", async () => {
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
  await router.push("/")
  const paragraphs = Array.from({ length: 220 }, (_, i) => `Paragraph **${i}**`).join("\n\n")
  const largeCode = "```ts\n" + "const x = 1;\n".repeat(3200) + "```"
  const wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: { readingId: "workspace-agent-1", ready: true },
    slots: { default: () => [h(AgentMarkdown, { text: paragraphs }), h(AgentMarkdown, { text: largeCode })] },
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
  })
  try {
    await flushPromises()
    const strongCount = wrapper.findAll("strong").length
    expect(strongCount).toBeGreaterThan(0)
    expect(strongCount).toBeLessThan(220)
    expect(wrapper.get("pre code").text().length).toBeLessThanOrEqual(textPageSize)
    expect(wrapper.find("[data-message-actions]").exists()).toBe(true)
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})
