import { expect, test } from "vitest"
import { capturePageOffset } from "./useConversationViewport.ts"

function box(parent: HTMLElement, data: Record<string, string>, top: number, height: number) {
  const element = document.createElement("div")
  Object.assign(element.dataset, data)
  element.getBoundingClientRect = () => new DOMRect(0, top, 600, height)
  parent.append(element)
  return element
}

test("a visible input above a rekeyed response cannot take its scroll anchor", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  box(root, { conversationRow: "input", conversationEntry: "input" }, -20, 80)
  const row = box(root, { conversationRow: "response-plan" }, 84, 316)
  box(row, { conversationEntry: "plan" }, 84, 64)
  box(row, { conversationEntry: "message" }, 148, 252)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-message" }, 84, 900)
  box(next, { conversationEntry: "message" }, 84, 900)
  expect(restore()).toBe(236)
})

test("an offscreen tool cannot hide its visible group when the other tools collapse", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  const row = box(root, { conversationRow: "response-plan" }, -300, 700)
  const group = box(row, { activityGroup: "tool-1" }, -120, 520)
  box(group, { conversationEntry: "tool-1" }, -80, 60)
  box(group, { conversationEntry: "tool-2" }, 10, 390)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-tools" }, -236, 900)
  box(next, { activityGroup: "tool-1" }, -56, 32)
  expect(restore()).toBe(364)
})

test("a surviving nested tool takes precedence over its group with the same ID", () => {
  const root = box(document.createElement("div"), {}, 0, 400)
  root.scrollTop = 300
  const row = box(root, { conversationRow: "response-plan" }, -300, 700)
  const group = box(row, { activityGroup: "tool-1" }, -40, 440)
  box(group, { conversationEntry: "tool-1" }, 20, 380)
  const restore = capturePageOffset(root, "later", "response-plan")
  row.remove()
  const next = box(root, { conversationRow: "response-tools" }, -250, 900)
  const open = box(next, { activityGroup: "tool-1" }, 10, 460)
  box(open, { conversationEntry: "tool-1" }, 90, 380)
  expect(restore()).toBe(370)
})
