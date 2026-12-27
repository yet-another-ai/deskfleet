import { getClient } from "@deskfleet/client/platform"
import { mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { expect, test, vi } from "vitest"
import { nextTick } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { useConversationReadingStore } from "../../stores/conversation-reading.ts"
import { useLayoutStore } from "../../stores/layout.ts"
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

test.each([0, 12])("a queued bottom restore survives a taller layout unless the reader moved (%i px)", async moved => {
  const pinia = createPinia()
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: SessionConversationPane }] })
  await router.push("/")
  useConversationReadingStore(pinia).session("30").scroll = { top: 5244, bottom: true }
  const wrapper = mount(SessionConversationPane, {
    props: { readingId: "30", loading: true },
    global: { plugins: [pinia, router, i18n], stubs: { ReadingSpotlight: true } },
  })
  try {
    const root = wrapper.get<HTMLElement>("[data-session-scroll-viewport]")
    let height = 633
    Object.defineProperties(root.element, { scrollHeight: { get: () => height }, clientHeight: { value: 600 } })
    vi.spyOn(root.element, "scrollTo").mockImplementation(() => { root.element.scrollTop = height - 600 })
    await wrapper.setProps({ loading: false, ready: true })
    expect(root.element.scrollTop).toBe(33)
    // The cached row heights become available before the native event.
    height = 5844
    root.element.scrollTop -= moved
    await root.trigger("scroll")
    expect(root.element.scrollTop).toBe(moved ? 33 - moved : 5244)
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
