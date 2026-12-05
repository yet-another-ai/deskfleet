import type { ApplicationEditAction } from "@deskfleet/client/application"
import { getClient } from "@deskfleet/client/platform"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { h } from "vue"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import type { ConversationResponse } from "../../services/agent-conversation.ts"
import { agentInput } from "../../test/agent.ts"
import AgentResponse from "./AgentResponse.vue"
import AgentUserMessage from "./AgentUserMessage.vue"
import SessionPaneContextMenu from "./SessionPaneContextMenu.vue"

let wrapper: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const page = () => new DOMWrapper(document.body)
const menuItems = () => page().findAll('[role="menuitem"]')
const itemByAction = (action: string) => page().get(`[data-pane-action="${action}"]`)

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

function sampleResponse(): ConversationResponse {
  return {
    id: "resp-1",
    kind: "response",
    live: false,
    last: true,
    turn: { id: "turn-1", state: "completed", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z" },
    steps: [{
      id: "msg-1",
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "Full assistant answer" }],
    }],
  }
}

function render(options: { withDesktopApi?: boolean; canScrollToBottom?: boolean } = {}) {
  pinia = createPinia()
  const edit = options.withDesktopApi ? vi.fn<(action: ApplicationEditAction) => Promise<void>>().mockResolvedValue() : undefined
  const inspect = options.withDesktopApi ? vi.fn<(point: { x: number; y: number }) => Promise<void>>().mockResolvedValue() : undefined
  const openExternal = options.withDesktopApi ? vi.fn<(url: string) => Promise<void>>().mockResolvedValue() : undefined
  const baseClient = getClient()
  const providedClient = {
    ...baseClient,
    ...(openExternal ? { openExternal } : {}),
    application: edit && inspect
      ? {
          restart: vi.fn().mockResolvedValue(undefined),
          edit,
          devtools: { isOpen: vi.fn().mockResolvedValue(false), toggle: vi.fn().mockResolvedValue(true), inspect, onChanged: () => () => {} },
        }
      : undefined,
  }
  let paneEl: HTMLElement | undefined
  let contentEl: HTMLElement | undefined
  wrapper = mount(SessionPaneContextMenu, {
    attachTo: document.body,
    props: {
      getContentElement: () => contentEl,
      getPaneElement: () => paneEl,
      canScrollToBottom: options.canScrollToBottom,
    },
    slots: {
      default: () => h("div", { "data-pane": "" }, [
        h("div", { "data-content": "" }, [
          h(AgentUserMessage, { input: agentInput({ content: [{ type: "text", text: "Hello user prompt" }] }) }),
          h(AgentResponse, { response: sampleResponse() }),
          h("a", { "data-ext-link": "", href: "https://deskfleet.app/docs" }, "DeskFleet docs"),
          h("a", { "data-res-link": "", href: "#", "data-resource-link": "src/main.ts" }, "main.ts"),
          h("div", { "data-code-block": "" }, [
            h("button", { type: "button", "data-code-copy": "const x = 1\nconst y = 2" }),
            h("pre", [h("code", { "data-code-body": "" }, "const x = 1\nconst y = 2")]),
          ]),
          h("div", { "data-blank": "" }, "Blank area"),
        ]),
        h("textarea", { "data-composer-input": "" }, ""),
        h("input", { "data-readonly": "", type: "text", readonly: true, value: "readonly text" }),
        h("input", { "data-checkbox": "", type: "checkbox" }),
      ]),
    },
    global: {
      plugins: [pinia, i18n],
      provide: { [platformClientKey as symbol]: providedClient },
    },
  })
  paneEl = wrapper.get<HTMLElement>("[data-pane]").element
  contentEl = wrapper.get<HTMLElement>("[data-content]").element
  return { view: wrapper, paneEl, contentEl, edit, inspect, openExternal }
}

test("right-clicking selected message text supports Copy, Quote selection, Copy message, and Find selection", async () => {
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  const { view } = render()
  const userBubble = view.get("[data-user-message-bubble]").element
  const walker = document.createTreeWalker(userBubble, NodeFilter.SHOW_TEXT)
  let textNode: Node | null = walker.nextNode()
  while (textNode && !textNode.textContent?.includes("Hello")) textNode = walker.nextNode()
  const range = document.createRange()
  range.setStart(textNode!, 0)
  range.setEnd(textNode!, 5)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)

  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 60, clientY: 80 })
  userBubble.dispatchEvent(event)
  await flushPromises()

  expect(event.defaultPrevented).toBe(true)
  expect(page().get('[role="menu"]').attributes("aria-label")).toBe("Conversation actions")
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["copy", "quote", "select-all", "copy-message", "search"])
  expect(itemByAction("search").text()).toBe("Find selection in session")

  await itemByAction("copy").trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenCalledExactlyOnceWith("Hello")

  // Quote selection inserts a Markdown blockquote into the composer and emits input.
  const composer = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  const onInput = vi.fn()
  composer.addEventListener("input", onInput)
  userBubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  await itemByAction("quote").trigger("click")
  await flushPromises()
  expect(composer.value).toBe("> Hello\n\n")
  expect(onInput).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(composer)

  // Re-open to test Find selection in session.
  userBubble.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  await itemByAction("search").trigger("click")
  await flushPromises()
  expect(view.emitted("search")).toEqual([["Hello"]])

  // Open on assistant response row to copy full assistant answer.
  window.getSelection()?.removeAllRanges()
  const assistantRow = view.findComponent(AgentResponse).element
  assistantRow.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["select-all", "copy-message", "search"])
  await itemByAction("copy-message").trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenLastCalledWith("Full assistant answer")
})

test("right-clicking links and code blocks offers Open link, Copy link address, and Copy code", async () => {
  const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue()
  const { view, openExternal } = render({ withDesktopApi: true })

  const extLink = view.get("[data-ext-link]").element
  extLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["select-all", "open-link", "copy-link", "search", "inspect"])
  await itemByAction("open-link").trigger("click")
  await flushPromises()
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://deskfleet.app/docs")

  extLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  await itemByAction("copy-link").trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenLastCalledWith("https://deskfleet.app/docs")

  const resLink = view.get("[data-res-link]").element
  const onResClick = vi.fn(e => e.preventDefault())
  resLink.addEventListener("click", onResClick)
  resLink.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  await itemByAction("open-link").trigger("click")
  await flushPromises()
  expect(onResClick).toHaveBeenCalledTimes(1)

  const code = view.get("[data-code-body]").element
  code.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["select-all", "copy-code", "search", "inspect"])
  await itemByAction("copy-code").trigger("click")
  await flushPromises()
  expect(writeText).toHaveBeenLastCalledWith("const x = 1\nconst y = 2")
})

test("right-clicking blank area supports Select all, Scroll to bottom, and Inspect element", async () => {
  const { view, contentEl, inspect } = render({ withDesktopApi: true, canScrollToBottom: true })
  const blank = view.get("[data-blank]").element
  blank.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 140, clientY: 260 }))
  await flushPromises()

  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["select-all", "search", "scroll-to-bottom", "inspect"])
  await itemByAction("scroll-to-bottom").trigger("click")
  await flushPromises()
  expect(view.emitted("scrollToBottom")).toHaveLength(1)

  blank.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 140, clientY: 260 }))
  await flushPromises()
  await itemByAction("inspect").trigger("click")
  await flushPromises()
  expect(inspect).toHaveBeenCalledExactlyOnceWith({ x: 140, y: 260 })
  expect(() => structuredClone(inspect!.mock.calls[0]![0])).not.toThrow()

  blank.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  await itemByAction("select-all").trigger("click")
  await flushPromises()
  expect(window.getSelection()?.toString()).toContain("Hello user prompt")
  expect(contentEl.contains(window.getSelection()?.anchorNode ?? null)).toBe(true)
})

test("editable inputs delegate Cut, Copy, Paste, Select all, Undo, and Redo to native application.edit in order", async () => {
  const { view, edit } = render({ withDesktopApi: true })
  const textarea = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  textarea.value = "hello world"
  textarea.focus()
  textarea.setSelectionRange(0, 5)

  textarea.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual([
    "cut",
    "copy",
    "paste",
    "select-all",
    "undo",
    "redo",
    "inspect",
  ])
  expect(page().findAll('[role="separator"]')).toHaveLength(2)

  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await flushPromises()
  await vi.waitFor(() => expect(document.activeElement).toBe(textarea))

  const observed: Array<{ action: ApplicationEditAction; focused: boolean; start: number; end: number }> = []
  edit!.mockImplementation(async action => {
    observed.push({ action, focused: document.activeElement === textarea, start: textarea.selectionStart, end: textarea.selectionEnd })
  })

  for (const [domAction, expected] of [
    ["cut", "cut"],
    ["copy", "copy"],
    ["paste", "paste"],
    ["select-all", "selectAll"],
    ["undo", "undo"],
    ["redo", "redo"],
  ] as const) {
    textarea.setSelectionRange(0, 5)
    textarea.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
    await flushPromises()
    await itemByAction(domAction).trigger("click")
    await flushPromises()
    expect(observed.at(-1)).toEqual({ action: expected, focused: true, start: 0, end: 5 })
  }
})

test("without native application.edit (e.g. Web), right-clicking an input leaves the native browser menu intact", async () => {
  const { view } = render({ withDesktopApi: false })
  const textarea = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })
  textarea.dispatchEvent(event)
  await flushPromises()

  expect(event.defaultPrevented).toBe(false)
  expect(page().find('[role="menu"]').exists()).toBe(false)
})

test("readOnly and non-text inputs omit mutating actions and prevented contextmenu events are not hijacked", async () => {
  const { view, edit } = render({ withDesktopApi: true })
  const readonlyInput = view.get<HTMLInputElement>("[data-readonly]").element
  readonlyInput.setSelectionRange(0, 8)
  readonlyInput.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["copy", "select-all", "inspect"])
  await itemByAction("copy").trigger("click")
  await flushPromises()
  expect(edit).toHaveBeenCalledExactlyOnceWith("copy")

  const checkbox = view.get<HTMLInputElement>("[data-checkbox]").element
  checkbox.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(menuItems().map(el => el.attributes("data-pane-action"))).toEqual(["select-all", "search", "inspect"])

  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" })
  await flushPromises()

  const blank = view.get("[data-blank]").element
  blank.addEventListener("contextmenu", e => e.preventDefault())
  blank.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(false)
})

test("touch-originated contextmenu events leave the native mobile selection toolbar intact", async () => {
  const { view } = render()
  const userBubble = view.get("[data-user-message-bubble]").element
  const touchEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true })
  Object.defineProperty(touchEvent, "pointerType", { value: "touch" })
  userBubble.dispatchEvent(touchEvent)
  await flushPromises()
  expect(touchEvent.defaultPrevented).toBe(false)
  expect(page().find('[role="menu"]').exists()).toBe(false)
})
