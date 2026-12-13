import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { previewUiPlugin } from "../../plugins/preview/plugin.ts"
import { router } from "../../router/index.ts"
import { createTestUiShell, type TestUiShellContext } from "../../test/ui-shell.ts"
import PreviewViewer from "./PreviewViewer.vue"

let wrapper: VueWrapper | null = null
let host: HTMLElement | null = null
let uiShell: TestUiShellContext | undefined

beforeAll(async () => {
  uiShell = await createTestUiShell({ api: getClient(), uiPlugins: [previewUiPlugin] })
})
afterAll(async () => {
  await uiShell?.dispose()
  uiShell = undefined
})
afterEach(() => {
  wrapper?.unmount(); host?.remove()
  wrapper = host = null
  vi.restoreAllMocks()
})

function setup(): HTMLElement {
  const pinia = createPinia()
  setActivePinia(pinia)
  host = document.createElement("div")
  document.body.appendChild(host)
  return host
}

test("splits inline Markdown when the card has room, like a Markdown tab", async () => {
  const { locale, settings } = getClient()
  const target = setup()
  wrapper = mount(PreviewViewer, {
    attachTo: target,
    props: {
      text: "# Plan\n\nShip it.\n",
      mimeType: "text/markdown",
      filename: "plan.md",
      mode: "inline",
      source: { sessionId: "s1", itemId: "plan.md" },
    },
    global: {
      plugins: [createPinia(), i18n, router],
      provide: { ...uiShell!.provide, [platformClientKey as symbol]: { platform: "web", locale, settings } },
    },
  })
  await flushPromises()

  await wrapper.get('[data-preview-action="split"]').trigger("click")
  await flushPromises()

  expect(wrapper.get('[data-preview-action="split"]').attributes("aria-pressed")).toBe("true")
  expect(wrapper.get("[data-preview-split]").attributes("aria-orientation")).toBe("vertical")
  expect(wrapper.findAll("pre [data-line]").length).toBe(3)
  expect(wrapper.find("[data-markdown-preview]").exists()).toBe(true)

  await wrapper.get('[data-preview-action="preview-markdown"]').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-preview-split]").exists()).toBe(false)
})

test("pins Markdown source and preview side by side and returns to a single lens", async () => {
  const { locale, settings } = getClient()
  const target = setup()
  wrapper = mount(PreviewViewer, {
    attachTo: target,
    props: {
      text: "# Plan\n\nShip it.\n",
      mimeType: "text/markdown",
      filename: "plan.md",
      mode: "tab",
      source: { sessionId: "s1", itemId: "plan.md" },
    },
    global: {
      plugins: [createPinia(), i18n, router],
      provide: { ...uiShell!.provide, [platformClientKey as symbol]: { platform: "web", locale, settings } },
    },
  })
  await flushPromises()

  const preview = wrapper.get('[data-preview-action="preview-markdown"]')
  expect(preview.attributes("aria-pressed")).toBe("true")
  expect(wrapper.find("[data-source-line-select]").exists()).toBe(false)

  await wrapper.get('[data-preview-action="split"]').trigger("click")
  await flushPromises()

  expect(wrapper.get('[data-preview-action="split"]').attributes("aria-pressed")).toBe("true")
  expect(wrapper.get("[data-preview-split]").attributes("aria-orientation")).toBe("vertical")
  expect(wrapper.findAll("pre [data-line]").length).toBe(3)
  expect(wrapper.find("[data-markdown-preview]").exists()).toBe(true)

  await wrapper.get('[data-preview-action="source"]').trigger("click")
  await flushPromises()

  expect(wrapper.find("[data-markdown-preview]").exists()).toBe(false)
  expect(wrapper.get("pre code").element.textContent).toBe("# Plan\n\nShip it.\n")
})
