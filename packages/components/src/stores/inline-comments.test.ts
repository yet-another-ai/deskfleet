import { createPinia, setActivePinia } from "pinia"
import { beforeEach, expect, test, vi } from "vitest"
import { defineComponent } from "vue"
import { mount } from "@vue/test-utils"
import { useSessionDraft } from "../composables/useSessionDraft.ts"
import { commentThreadsToBlocks, commentThreadToBlocks, formatCommentThreadText } from "../services/inline-comments.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { useInlineCommentsStore } from "./inline-comments.ts"

beforeEach(() => {
  setActivePinia(createPinia())
})

test("threads own stable IDs and adding or deleting comments above never shifts another thread's body", () => {
  const store = useInlineCommentsStore()
  const lower = store.createThread({
    sessionId: "s1",
    label: "plan.md · L20",
    uri: "deskfleet://comment/blocks/plan.md%20%C2%B7%20L20",
    quote: "@@ /workspace/plan.md (L20) @@\nLower paragraph.",
    body: "Fix the lower paragraph",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 4, endIndex: 4, startLine: 20, endLine: 20 },
  })
  const upper = store.createThread({
    sessionId: "s1",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan.md%20%C2%B7%20L3",
    quote: "@@ /workspace/plan.md (L3) @@\nUpper paragraph.",
    body: "Tighten the intro",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })

  expect(store.pendingThreads("s1").map(t => [t.id, t.messages[0]?.body])).toEqual([
    [lower.id, "Fix the lower paragraph"],
    [upper.id, "Tighten the intro"],
  ])

  store.removeThread("s1", upper.id)
  expect(store.findThread("s1", lower.id)?.messages[0]?.body).toBe("Fix the lower paragraph")
})

test("thread lifecycle supports draft save, submission, Agent replies, user follow-up reopen, resolve, and empty discard", () => {
  const store = useInlineCommentsStore()
  const empty = store.createThread({
    sessionId: "s1",
    label: "plan.md · L1",
    uri: "deskfleet://comment/blocks/l1",
    quote: "@@ plan.md (L1) @@\n# Title",
    anchor: { kind: "blocks", targetKey: "t1", startIndex: 0, endIndex: 0, startLine: 1, endLine: 1 },
  })
  expect(store.pendingThreads("s1")).toHaveLength(0)
  expect(store.discardIfEmpty("s1", empty.id)).toBe(true)
  expect(store.threadsForSession("s1")).toHaveLength(0)

  const thread = store.createThread({
    sessionId: "s1",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/l3",
    quote: "@@ plan.md (L3) @@\nShip it.",
    anchor: { kind: "blocks", targetKey: "t1", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })
  store.saveDraftBody("s1", thread.id, "Clarify rollout step")
  expect(store.pendingThreads("s1").map(t => t.id)).toEqual([thread.id])

  store.markSubmitted("s1", [thread.id])
  expect(store.pendingThreads("s1")).toHaveLength(0)
  expect(store.findThread("s1", thread.id)?.status).toBe("submitted")

  const agentReply = store.addReply("s1", thread.id, "Added canary rollout step.", "agent")
  expect(agentReply?.author).toBe("agent")
  expect(store.findThread("s1", thread.id)?.status).toBe("submitted")

  store.resolveThread("s1", thread.id)
  expect(store.findThread("s1", thread.id)?.status).toBe("resolved")

  // A user reply on a resolved thread reopens it as a pending draft for the next turn.
  const followUp = store.addReply("s1", thread.id, "Also mention rollback trigger", "user")
  expect(followUp).toBeDefined()
  expect(store.findThread("s1", thread.id)?.status).toBe("draft")
  expect(store.pendingThreads("s1").map(t => t.id)).toEqual([thread.id])

  const formatted = formatCommentThreadText(store.findThread("s1", thread.id)!)
  expect(formatted).toContain("- User: Clarify rollout step")
  expect(formatted).toContain("- Agent: Added canary rollout step.")
  expect(formatted).toContain("- User: Also mention rollback trigger")

  store.deleteMessage("s1", thread.id, followUp!.id)
  expect(store.findThread("s1", thread.id)?.messages).toHaveLength(2)
})

test("commentThreadToBlocks emits resource and optional image blocks for ACP submission", () => {
  const store = useInlineCommentsStore()
  const thread = store.createThread({
    sessionId: "s2",
    label: "diagram.svg · 10%, 20% (30%×40%)",
    uri: "deskfleet://comment/region/diagram",
    quote: "@@ /workspace/diagram.svg (svg region) @@",
    body: "Align icon vertically",
    previewImage: { mimeType: "image/png", data: "iVBORw0KGgo=" },
    anchor: { kind: "region", targetKey: "preview:diagram.svg:image", x: 0.1, y: 0.2, width: 0.3, height: 0.4 },
  })
  const blocks = commentThreadToBlocks(thread)
  expect(blocks).toEqual([
    {
      type: "resource",
      resource: {
        uri: "deskfleet://comment/region/diagram",
        mimeType: "text/plain",
        text: "@@ /workspace/diagram.svg (svg region) @@\n\nComment:\nAlign icon vertically",
      },
    },
    { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
  ])
  expect(commentThreadsToBlocks([thread])).toEqual(blocks)
})

test("useSessionDraft submits pending inline comment threads and preserves them as draft on failure", async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const agents = useAgentSessionsStore(pinia)
  const comments = useInlineCommentsStore(pinia)
  const thread = comments.createThread({
    sessionId: "s-draft",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan",
    quote: "@@ plan.md (L3) @@\nShip it.",
    body: "Add rollback note",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })

  let api!: ReturnType<typeof useSessionDraft>
  const Harness = defineComponent({
    setup() {
      api = useSessionDraft(() => "s-draft", () => ({ kind: "local" }))
      return () => null
    },
  })
  const wrapper = mount(Harness, { global: { plugins: [pinia] } })
  try {
    expect(api.canSubmitDraft()).toBe(true)

    const submitSpy = vi.spyOn(agents, "submit").mockRejectedValueOnce(new Error("offline"))
    await expect(api.submitToSession("s-draft", "backlog")).rejects.toThrow("offline")
    expect(comments.findThread("s-draft", thread.id)?.status).toBe("draft")

    submitSpy.mockResolvedValueOnce(undefined as never)
    expect(await api.submitToSession("s-draft", "backlog")).toBe(true)
    expect(submitSpy).toHaveBeenLastCalledWith(
      "s-draft",
      commentThreadsToBlocks([thread]),
      "backlog",
      undefined,
      "",
      { mentions: [], attachmentIds: [] },
    )
    expect(comments.findThread("s-draft", thread.id)?.status).toBe("submitted")
    expect(comments.pendingThreads("s-draft")).toHaveLength(0)
  } finally {
    wrapper.unmount()
  }
})
