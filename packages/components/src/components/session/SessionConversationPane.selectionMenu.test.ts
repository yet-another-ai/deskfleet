import type { SelectionMenuActionEvent, SelectionMenuApi, SelectionMenuState } from "@deskfleet/client/selection-menu"
import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { h } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import type { ConversationEntry } from "../../services/agent-conversation.ts"
import { agentInput } from "../../test/agent.ts"
import AgentConversation from "./AgentConversation.vue"
import SessionConversationPane from "./SessionConversationPane.vue"

let pinia: ReturnType<typeof createPinia> | undefined
const wrappers: VueWrapper[] = []

beforeEach(() => {
  i18n.global.locale.value = "en-US"
  window.getSelection()?.removeAllRanges()
  pinia = createPinia()
  setActivePinia(pinia)
})

afterEach(async () => {
  for (const w of wrappers.splice(0).reverse()) w.unmount()
  window.getSelection()?.removeAllRanges()
  if (pinia) {
    disposePinia(pinia)
    pinia = undefined
  }
  vi.restoreAllMocks()
  await flushPromises()
})

function createMockSelectionMenu() {
  const states: SelectionMenuState[] = []
  let actionListener: ((event: SelectionMenuActionEvent) => void) | undefined
  const unsubscribe = vi.fn(() => { actionListener = undefined })
  const api: SelectionMenuApi = {
    setState: vi.fn(async (state: SelectionMenuState) => { states.push(state) }),
    onAction: vi.fn(listener => {
      actionListener = listener
      return unsubscribe
    }),
  }
  return {
    api,
    states,
    unsubscribe,
    emit: (event: SelectionMenuActionEvent) => actionListener?.(event),
  }
}

async function mountPane(options: {
  selectionMenu: SelectionMenuApi
  readingId?: string
  showComposer?: boolean
  composerDisabled?: boolean
  loading?: boolean
  ready?: boolean
  projection?: ConversationEntry[]
}) {
  const readingId = options.readingId ?? "session-1"
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: "/sessions/:sessionId", component: { template: "<div />" } }],
  })
  await router.push(`/sessions/${readingId}`)
  const providedClient = { ...getClient(), selectionMenu: options.selectionMenu }
  const projection = options.projection ?? [
    { id: "input-1", kind: "input", input: agentInput({ id: "1", content: [{ type: "text", text: "Hello alpha\nSecond line" }] }) },
  ]
  const wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: {
      readingId,
      sessionId: readingId,
      ready: options.ready ?? true,
      loading: options.loading ?? false,
      showComposer: options.showComposer ?? true,
      composerActive: options.showComposer ?? true,
    },
    global: {
      plugins: [pinia!, router, i18n],
      provide: { [platformClientKey as symbol]: providedClient },
      stubs: {
        ReadingSpotlight: true,
        AgentContent: {
          props: ["content"],
          template: "<div data-msg-text>{{ content.map(b => b.type === 'text' ? b.text : '').join('\\n') }}</div>",
        },
      },
    },
    slots: {
      default: ({ focusedEntry }: { focusedEntry?: string }) =>
        h(AgentConversation, { sessionId: readingId, projection, locateEntry: focusedEntry }),
      ...(options.showComposer === false
        ? {}
        : { composer: () => h("textarea", { "data-composer-input": "", disabled: options.composerDisabled ?? false }) }),
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return wrapper
}

function selectTextRange(container: Element, startOffset: number, endOffset: number) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT)
  const textNode = walker.nextNode()
  if (!textNode) throw new Error("No text node found")
  const range = document.createRange()
  range.setStart(textNode, startOffset)
  range.setEnd(textNode, endOffset)
  const selection = window.getSelection()!
  selection.removeAllRanges()
  selection.addRange(range)
  document.dispatchEvent(new Event("selectionchange"))
}

test("syncs native selection menu capabilities, locale changes, editable focus, and selection boundaries", async () => {
  const mock = createMockSelectionMenu()
  const view = await mountPane({ selectionMenu: mock.api })

  expect(mock.states.at(-1)).toEqual({
    canSearch: true,
    canQuote: true,
    searchLabel: "Find in session",
    quoteLabel: "Quote selection",
  })

  // Locale updates propagate immediately.
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  await flushPromises()
  expect(mock.states.at(-1)).toEqual({
    canSearch: true,
    canQuote: true,
    searchLabel: "在会话中查找",
    quoteLabel: "引用选中文本",
  })
  i18n.global.locale.value = "en-US"
  await flushPromises()

  // Focusing the composer suppresses both search and quote.
  const composer = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  composer.focus()
  composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: false })

  composer.blur()
  composer.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })

  // Single-line selection inside message content enables both; multi-line disables search while keeping quote.
  const msg = view.get("[data-msg-text]").element
  selectTextRange(msg, 6, 11) // "alpha"
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })

  selectTextRange(msg, 6, 18) // "alpha\nSecond"
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: true })

  // Disabling the composer updates canQuote reactively via MutationObserver.
  composer.disabled = true
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: false })

  composer.disabled = false
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: true })

  // Selection outside pane content disables both.
  const outside = document.createElement("p")
  outside.textContent = "Outside chrome"
  document.body.appendChild(outside)
  try {
    selectTextRange(outside, 0, 7)
    await flushPromises()
    expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: false })
  } finally {
    outside.remove()
  }

  // Unmounting resets native selection menu and unsubscribes listener.
  view.unmount()
  wrappers.pop()
  await flushPromises()
  expect(mock.states.at(-1)).toEqual({
    canSearch: false,
    canQuote: false,
    searchLabel: "",
    quoteLabel: "",
  })
  expect(mock.unsubscribe).toHaveBeenCalledOnce()
})

test("native selection menu actions trigger in-session search and composer quoting", async () => {
  const mock = createMockSelectionMenu()
  const view = await mountPane({ selectionMenu: mock.api })
  const msg = view.get("[data-msg-text]").element
  const composer = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  const onInput = vi.fn()
  composer.addEventListener("input", onInput)

  // Live selection search seeds the search bar and navigates matches.
  selectTextRange(msg, 6, 11) // "alpha"
  await flushPromises()
  mock.emit({ action: "search" })
  await flushPromises()

  const searchBar = view.get("[data-session-search-bar]")
  expect(searchBar.get<HTMLInputElement>("input").element.value).toBe("alpha")
  expect(searchBar.get("[role=status]").text()).toBe("1 of 1")

  // Close search bar so focus is no longer inside an editable input, then quote using native selectedText fallback.
  await searchBar.get("input").trigger("keydown", { key: "Escape" })
  await flushPromises()
  window.getSelection()?.removeAllRanges()
  mock.emit({ action: "quote", selectedText: "Line one\nLine two" })
  await flushPromises()

  expect(composer.value).toBe("> Line one\n> Line two\n\n")
  expect(onInput).toHaveBeenCalledTimes(1)
  expect(document.activeElement).toBe(composer)
})

test("overlapping pane mount/unmount preserves the newly mounted pane selection menu state", async () => {
  const mock = createMockSelectionMenu()
  const first = await mountPane({ selectionMenu: mock.api, readingId: "session-1", showComposer: false })
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: false })

  const second = await mountPane({ selectionMenu: mock.api, readingId: "session-2", showComposer: true })
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })

  // Unmounting the first pane must not clear the second pane's active menu state.
  first.unmount()
  wrappers.splice(wrappers.indexOf(first), 1)
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })
  expect(mock.unsubscribe).not.toHaveBeenCalled()

  second.unmount()
  wrappers.splice(wrappers.indexOf(second), 1)
  await flushPromises()
  expect(mock.states.at(-1)).toEqual({ canSearch: false, canQuote: false, searchLabel: "", quoteLabel: "" })
  expect(mock.unsubscribe).toHaveBeenCalledOnce()
})
