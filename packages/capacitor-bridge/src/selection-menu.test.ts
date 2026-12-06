import { expect, test, vi } from "vitest"
import { createCapacitorSelectionMenuApi, type SelectionMenuBridgePayload, type SelectionMenuBridgePlugin } from "./selection-menu.ts"

test("forwards state updates, filters payloads, and cleans up listener on unsubscribe", async () => {
  let emit: ((data: SelectionMenuBridgePayload) => void) | undefined
  const remove = vi.fn(async () => {})
  const setSelectionMenu = vi.fn<SelectionMenuBridgePlugin["setSelectionMenu"]>(async () => {})
  const api = createCapacitorSelectionMenuApi({
    setSelectionMenu,
    addListener: vi.fn(async (_name, fn) => { emit = fn; return { remove } }),
  })

  await api.setState({ canSearch: true, canQuote: false, searchLabel: "Find in session", quoteLabel: "Quote selection" })
  expect(setSelectionMenu).toHaveBeenCalledExactlyOnceWith({ canSearch: true, canQuote: false, searchLabel: "Find in session", quoteLabel: "Quote selection" })

  const received: unknown[] = []
  const off = api.onAction(event => received.push(event))
  await Promise.resolve()

  emit?.({ action: "search", selectedText: "needle" })
  emit?.({ action: "quote" })
  emit?.({ action: "invalid" })
  expect(received).toEqual([{ action: "search", selectedText: "needle" }, { action: "quote" }])

  off()
  emit?.({ action: "search", selectedText: "ignored" })
  await Promise.resolve()
  expect(received).toHaveLength(2)
  expect(remove).toHaveBeenCalledOnce()
})
