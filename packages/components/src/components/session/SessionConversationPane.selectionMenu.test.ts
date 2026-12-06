import type { SelectionMenuActionEvent, SelectionMenuApi, SelectionMenuState } from "@deskfleet/client/selection-menu"
import { getClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { h } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { agentInput } from "../../test/agent.ts"
import AgentConversation from "./AgentConversation.vue"
import SessionConversationPane from "./SessionConversationPane.vue"

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) dispose()
  window.getSelection()?.removeAllRanges()
  vi.restoreAllMocks()
  await flushPromises()
})

function createMockMenu() {
  const states: SelectionMenuState[] = []
  let onEvent: ((event: SelectionMenuActionEvent) => void) | undefined
  const unsubscribe = vi.fn(() => { onEvent = undefined })
  const api: SelectionMenuApi = {
    setState: vi.fn(async state => { states.push(state) }),
    onAction: vi.fn(listener => { onEvent = listener; return unsubscribe }),
  }
  return { api, states, unsubscribe, emit: (event: SelectionMenuActionEvent) => onEvent?.(event) }
}

async function mountPane(selectionMenu: SelectionMenuApi, options: { id?: string; showComposer?: boolean } = {}): Promise<VueWrapper> {
  i18n.global.locale.value = "en-US"
  const pinia = createPinia()
  setActivePinia(pinia)
  cleanup.push(() => disposePinia(pinia))

  const id = options.id ?? "session-1"
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/sessions/:sessionId", component: { template: "<div />" } }] })
  await router.push(`/sessions/${id}`)
  const projection = [{ id: "input-1", kind: "input" as const, input: agentInput({ id: "1", content: [{ type: "text", text: "Hello alpha\nSecond line" }] }) }]
  const wrapper = mount(SessionConversationPane, {
    attachTo: document.body,
    props: { readingId: id, sessionId: id, ready: true, showComposer: options.showComposer ?? true, composerActive: options.showComposer ?? true },
    global: {
      plugins: [pinia, router, i18n],
      provide: { [platformClientKey as symbol]: { ...getClient(), selectionMenu } },
      stubs: { ReadingSpotlight: true, AgentContent: { props: ["content"], template: "<div data-msg-text>{{ content.map(b => b.text ?? '').join('\\n') }}</div>" } },
    },
    slots: {
      default: ({ focusedEntry }: { focusedEntry?: string }) => h(AgentConversation, { sessionId: id, projection, locateEntry: focusedEntry }),
      ...(options.showComposer === false ? {} : { composer: () => h("textarea", { "data-composer-input": "" }) }),
    },
  })
  cleanup.push(() => wrapper.unmount())
  await flushPromises()
  return wrapper
}

function selectRange(el: Element, start: number, end: number) {
  const node = document.createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode()!
  const range = document.createRange()
  range.setStart(node, start); range.setEnd(node, end)
  window.getSelection()!.removeAllRanges()
  window.getSelection()!.addRange(range)
  document.dispatchEvent(new Event("selectionchange"))
}

test("syncs locale, editable focus, selection scope, actions, and overlapping pane stack", async () => {
  const mock = createMockMenu()
  const first = await mountPane(mock.api, { id: "s1", showComposer: false })
  expect(mock.states.at(-1)).toEqual({ canSearch: true, canQuote: false, searchLabel: "Find in session", quoteLabel: "Quote selection" })

  const view = await mountPane(mock.api, { id: "s2", showComposer: true })
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })

  i18n.global.locale.value = "zh-cmn-Hans-CN"
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ searchLabel: "在会话中查找", quoteLabel: "引用选中文本" })
  i18n.global.locale.value = "en-US"
  await flushPromises()

  const composer = view.get<HTMLTextAreaElement>("[data-composer-input]").element
  composer.focus(); composer.dispatchEvent(new FocusEvent("focusin", { bubbles: true }))
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: false })

  composer.blur(); composer.dispatchEvent(new FocusEvent("focusout", { bubbles: true }))
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })

  const msg = view.get("[data-msg-text]").element
  selectRange(msg, 6, 18) // "alpha\nSecond" (multiline disables search)
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: false, canQuote: true })

  selectRange(msg, 6, 11) // "alpha" -> search opens pre-filled
  await flushPromises()
  expect(mock.states.at(-1)).toMatchObject({ canSearch: true, canQuote: true })
  mock.emit({ action: "search" })
  await flushPromises()
  const searchBar = view.get("[data-session-search-bar]")
  expect(searchBar.get<HTMLInputElement>("input").element.value).toBe("alpha")
  expect(searchBar.get("[role=status]").text()).toBe("1 of 1")

  await searchBar.get("input").trigger("keydown", { key: "Escape" })
  await flushPromises()
  window.getSelection()?.removeAllRanges()
  mock.emit({ action: "quote", selectedText: "Line one\nLine two" })
  await flushPromises()
  expect(composer.value).toBe("> Line one\n> Line two\n\n")
  expect(document.activeElement).toBe(composer)

  // Unmounting the background pane keeps the foreground pane active; unmounting the last resets native state.
  first.unmount()
  await flushPromises()
  expect(mock.unsubscribe).not.toHaveBeenCalled()

  view.unmount()
  await flushPromises()
  expect(mock.states.at(-1)).toEqual({ canSearch: false, canQuote: false, searchLabel: "", quoteLabel: "" })
  expect(mock.unsubscribe).toHaveBeenCalledOnce()
})
