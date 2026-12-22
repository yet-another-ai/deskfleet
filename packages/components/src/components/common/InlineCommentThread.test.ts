import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import type { CommentThread } from "../../services/inline-comments.ts"
import InlineCommentThread from "./InlineCommentThread.vue"

const wrappers: VueWrapper[] = []
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount() })

function makeThread(overrides: Partial<CommentThread> = {}): CommentThread {
  const now = "2026-12-22T00:00:00.000Z"
  return {
    id: "thread-1",
    sessionId: "s1",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan",
    quote: "@@ plan.md (L3) @@\nShip it.",
    status: "draft",
    messages: [],
    createdAt: now,
    updatedAt: now,
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
    ...overrides,
  }
}

test("new empty thread opens composer, saves on Ctrl+Enter, and cancels on Escape", async () => {
  const view = mount(InlineCommentThread, {
    attachTo: document.body,
    props: { thread: makeThread(), focused: true },
    global: { plugins: [i18n] },
  })
  wrappers.push(view)
  await flushPromises()

  const input = view.get<HTMLTextAreaElement>("[data-inline-comment-input]")
  expect(document.activeElement).toBe(input.element)
  expect(view.get("[data-inline-comment-save]").attributes("disabled")).toBeDefined()

  await input.setValue("Needs an error-handling note")
  await input.trigger("keydown", { key: "Enter", ctrlKey: true })
  expect(view.emitted("save")).toEqual([["Needs an error-handling note"]])

  await input.trigger("keydown", { key: "Escape" })
  expect(view.emitted("cancel")).toHaveLength(1)
})

test("saved, submitted, and resolved threads render markdown and support edit, reply, resolve, expand, and reopen", async () => {
  const thread = makeThread({
    status: "submitted",
    messages: [
      { id: "m1", author: "user", body: "Clarify `timeout`", createdAt: "2026-12-22T00:00:00.000Z" },
      { id: "m2", author: "agent", body: "Updated to 15s.", createdAt: "2026-12-22T00:01:00.000Z" },
    ],
  })
  const view = mount(InlineCommentThread, {
    props: { thread },
    global: { plugins: [i18n] },
  })
  wrappers.push(view)
  // Markdown body renders synchronously on the initial mount tick (no async pop-in inside SpringCollapse).
  expect(view.findAll("[data-inline-comment-body]").map(n => n.text().trim())).toEqual(["Clarify timeout", "Updated to 15s."])
  expect(view.find("[data-inline-comment-body] code").text()).toBe("timeout")
  expect(view.findAll("[data-inline-comment-avatar]")).toHaveLength(2)
  expect(view.findAll("[data-inline-comment-time]")).toHaveLength(2)
  // Agent messages do not show an Edit button; only user messages do.
  expect(view.findAll("[data-inline-comment-edit]")).toHaveLength(1)

  await view.setProps({ thread: makeThread({ status: "draft", messages: [thread.messages[0]!] }) })
  expect(view.findAll("[data-inline-comment-time]")).toHaveLength(0)
  await view.setProps({ thread })

  await view.get("[data-inline-comment-edit]").trigger("click")
  await view.get("[data-inline-comment-input]").setValue("Clarify 15s timeout")
  await view.get("[data-inline-comment-save]").trigger("click")
  expect(view.emitted("edit")).toEqual([["m1", "Clarify 15s timeout"]])

  await view.get("[data-inline-comment-start-reply]").trigger("click")
  await view.get("[data-inline-comment-input]").setValue("Looks good now")
  await view.get("[data-inline-comment-save]").trigger("click")
  expect(view.emitted("reply")).toEqual([["Looks good now"]])

  await view.get("[data-inline-comment-resolve]").trigger("click")
  expect(view.emitted("resolve")).toHaveLength(1)

  await view.setProps({ thread: { ...thread, status: "resolved" } })
  expect(view.find("[data-inline-comment-messages]").exists()).toBe(false)
  expect(view.find("[data-inline-comment-reopen]").exists()).toBe(false)
  await view.get("[data-inline-comment-expand-resolved]").trigger("click")
  expect(view.findAll("[data-inline-comment-body]")).toHaveLength(2)
  await view.get("[data-inline-comment-reopen]").trigger("click")
  expect(view.emitted("reopen")).toHaveLength(1)
})
