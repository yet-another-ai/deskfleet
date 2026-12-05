import type { PluginListenerHandle } from "@capacitor/core"
import { expect, test, vi } from "vitest"
import {
  createCapacitorSelectionMenuApi,
  parseSelectionMenuAction,
  type SelectionMenuBridgePayload,
  type SelectionMenuBridgePlugin,
} from "./selection-menu.ts"

test("parseSelectionMenuAction accepts search/quote actions and rejects unknown payloads", () => {
  expect(parseSelectionMenuAction({ action: "search", selectedText: "alpha" })).toEqual({
    action: "search",
    selectedText: "alpha",
  })
  expect(parseSelectionMenuAction({ action: "quote" })).toEqual({ action: "quote" })
  expect(parseSelectionMenuAction({ action: "copy", selectedText: "alpha" })).toBeUndefined()
  expect(parseSelectionMenuAction(undefined)).toBeUndefined()
})

test("createCapacitorSelectionMenuApi forwards state updates and stops delivering events after unsubscribe", async () => {
  let listener: ((data: SelectionMenuBridgePayload) => void) | undefined
  const remove = vi.fn(async () => {})
  const setSelectionMenu = vi.fn<SelectionMenuBridgePlugin["setSelectionMenu"]>(async () => {})
  const plugin: SelectionMenuBridgePlugin = {
    setSelectionMenu,
    addListener: vi.fn(async (_name, fn): Promise<PluginListenerHandle> => {
      listener = fn
      return { remove }
    }),
  }

  const api = createCapacitorSelectionMenuApi(plugin)
  await api.setState({
    canSearch: true,
    canQuote: false,
    searchLabel: "Find in session",
    quoteLabel: "Quote selection",
  })
  expect(setSelectionMenu).toHaveBeenCalledExactlyOnceWith({
    canSearch: true,
    canQuote: false,
    searchLabel: "Find in session",
    quoteLabel: "Quote selection",
  })

  const received: unknown[] = []
  const off = api.onAction(event => received.push(event))
  await Promise.resolve()

  listener?.({ action: "search", selectedText: "needle" })
  listener?.({ action: "quote", selectedText: "quoted line" })
  listener?.({ action: "invalid" })
  expect(received).toEqual([
    { action: "search", selectedText: "needle" },
    { action: "quote", selectedText: "quoted line" },
  ])

  off()
  listener?.({ action: "search", selectedText: "after-unsub" })
  expect(received).toHaveLength(2)
  await Promise.resolve()
  expect(remove).toHaveBeenCalledOnce()
})
