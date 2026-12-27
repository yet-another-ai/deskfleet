import { expect, test, vi } from "vitest"
import {
  createCapacitorTerminalKeyboardApi,
  normalizeTerminalKeyboardPayload,
  type TerminalKeyboardBridgePayload,
  type TerminalKeyboardBridgePlugin,
} from "./terminal-keyboard.ts"

test("normalizes terminal keyboard bridge payloads and drops invalid events", () => {
  expect(normalizeTerminalKeyboardPayload({ kind: "text", text: "ls -la" })).toEqual({ kind: "text", text: "ls -la" })
  expect(normalizeTerminalKeyboardPayload({ kind: "text", text: "" })).toBeNull()
  expect(normalizeTerminalKeyboardPayload({ kind: "paste", text: "secret\n" })).toEqual({ kind: "paste", text: "secret\n" })
  expect(normalizeTerminalKeyboardPayload({ kind: "key", key: "c", ctrl: true, alt: false })).toEqual({ kind: "key", key: "c", ctrl: true })
  expect(normalizeTerminalKeyboardPayload({ kind: "key", key: "" })).toBeNull()
  expect(normalizeTerminalKeyboardPayload({ kind: "blur" })).toEqual({ kind: "blur" })
  expect(normalizeTerminalKeyboardPayload({ kind: "unknown" })).toBeNull()
  expect(normalizeTerminalKeyboardPayload(null)).toBeNull()
})

test("forwards setActive and subscribes to events only when native keyboard owns focus", async () => {
  const setTerminalKeyboard = vi.fn<TerminalKeyboardBridgePlugin["setTerminalKeyboard"]>(async () => {})
  const addListener = vi.fn<TerminalKeyboardBridgePlugin["addListener"]>()

  const androidApi = createCapacitorTerminalKeyboardApi({ setTerminalKeyboard, addListener }, { ownsFocus: false })
  expect(androidApi.ownsFocus).toBe(false)
  expect(androidApi.onInput).toBeUndefined()
  await androidApi.setActive(true)
  await androidApi.setActive(false)
  expect(setTerminalKeyboard).toHaveBeenNthCalledWith(1, { active: true })
  expect(setTerminalKeyboard).toHaveBeenNthCalledWith(2, { active: false })
  expect(addListener).not.toHaveBeenCalled()

  let emit: ((data: TerminalKeyboardBridgePayload) => void) | undefined
  const remove = vi.fn(async () => {})
  addListener.mockImplementation(async (_name, fn) => {
    emit = fn
    return { remove }
  })

  const iosApi = createCapacitorTerminalKeyboardApi({ setTerminalKeyboard, addListener }, { ownsFocus: true })
  expect(iosApi.ownsFocus).toBe(true)
  const received: unknown[] = []
  const off = iosApi.onInput!(event => received.push(event))
  await Promise.resolve()

  emit?.({ kind: "text", text: "git" })
  emit?.({ kind: "key", key: "Enter" })
  emit?.({ kind: "paste", text: "hello" })
  emit?.({ kind: "blur" })
  emit?.({ kind: "bogus" })
  expect(received).toEqual([
    { kind: "text", text: "git" },
    { kind: "key", key: "Enter" },
    { kind: "paste", text: "hello" },
    { kind: "blur" },
  ])

  off()
  emit?.({ kind: "text", text: "ignored" })
  await Promise.resolve()
  expect(received).toHaveLength(4)
  expect(remove).toHaveBeenCalledOnce()
})
