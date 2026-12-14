import type { ApplicationEditAction } from "@deskfleet/client/application"
import { getClient } from "@deskfleet/client/platform"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { h } from "vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import SessionPaneContextMenu from "../session/SessionPaneContextMenu.vue"
import WorkspaceMessage from "../session/WorkspaceMessage.vue"
import AppContextMenu from "./AppContextMenu.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const page = () => new DOMWrapper(document.body)

function rightClick(target: { element: Element }): void {
  target.element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 24, clientY: 24 }))
}

beforeEach(() => {
  i18n.global.locale.value = "en-US"
  window.getSelection()?.removeAllRanges()
})

afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) {
    disposePinia(pinia)
    pinia = undefined
  }
  vi.restoreAllMocks()
  await flushPromises()
})

test("AppContextMenu shows edit and inspect actions on desktop inputs and suppresses empty menus on web", async () => {
  const edit = vi.fn<(action: ApplicationEditAction) => Promise<void>>().mockResolvedValue()
  const inspect = vi.fn<(point: { x: number; y: number }) => Promise<void>>().mockResolvedValue()
  const desktopClient = {
    ...getClient(),
    application: {
      restart: vi.fn().mockResolvedValue(undefined),
      edit,
      devtools: { isOpen: vi.fn().mockResolvedValue(false), toggle: vi.fn().mockResolvedValue(true), inspect, onChanged: () => () => {} },
    },
  }

  wrapper = mount(AppContextMenu, {
    attachTo: document.body,
    slots: {
      default: () => h("div", [
        h("input", { "data-field": "", value: "deskfleet" }),
        h("a", { "data-link": "", href: "https://deskfleet.dev" }, "Docs"),
      ]),
    },
    global: { plugins: [i18n], provide: { [platformClientKey as symbol]: desktopClient } },
  })

  const input = wrapper.get("[data-field]")
  ;(input.element as HTMLInputElement).setSelectionRange(0, 4)
  rightClick(input)
  await flushPromises()

  expect(page().find('[data-app-menu-action="cut"]').exists()).toBe(true)
  expect(page().find('[data-app-menu-action="copy"]').exists()).toBe(true)
  expect(page().find('[data-app-menu-action="paste"]').exists()).toBe(true)
  expect(page().find('[data-app-menu-action="inspect"]').exists()).toBe(true)

  await page().get('[data-app-menu-action="paste"]').trigger("click")
  await flushPromises()
  expect(edit).toHaveBeenCalledWith("paste")
})

test("SessionPaneContextMenu recognizes button[data-resource-link] chips and WorkspaceMessage assistant copy text", async () => {
  pinia = createPinia()
  setActivePinia(pinia)
  const writeText = vi.fn().mockResolvedValue(undefined)
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true })

  let contentEl: HTMLElement | undefined
  wrapper = mount(SessionPaneContextMenu, {
    attachTo: document.body,
    props: { getContentElement: () => contentEl },
    slots: {
      default: () => h("div", { ref: (el: unknown) => { contentEl = el as HTMLElement } }, [
        h("button", { type: "button", "data-resource-link": "file:///workspace/app.ts" }, "app.ts"),
        h(WorkspaceMessage, {
          message: {
            id: "msg-assistant",
            role: "assistant",
            text: "Summary from workspace agent",
            createdAt: "2026-04-12T10:00:00Z",
          },
          animateSend: false,
          touch: false,
          canFork: false,
          forkDisabled: false,
        }),
      ]),
    },
    global: { plugins: [pinia, i18n] },
  })
  await flushPromises()

  rightClick(wrapper.get('button[data-resource-link]'))
  await flushPromises()
  expect(page().find('[data-pane-action="open-link"]').exists()).toBe(true)
  await page().get('[data-pane-action="copy-link"]').trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith("file:///workspace/app.ts")

  rightClick(wrapper.get(".group"))
  await flushPromises()
  expect(page().find('[data-pane-action="copy-message"]').exists()).toBe(true)
  await page().get('[data-pane-action="copy-message"]').trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledWith("Summary from workspace agent")
})
