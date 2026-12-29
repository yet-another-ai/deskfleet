import { createPinia, setActivePinia } from "pinia"
import { beforeEach, expect, test, vi } from "vitest"
import { defineComponent } from "vue"
import { mount } from "@vue/test-utils"
import { useSessionDraft } from "../composables/useSessionDraft.ts"
import { commentThreadsToBlocks, commentThreadToBlocks, formatCommentThreadText } from "../services/inline-comments.ts"
import { useAgentSessionsStore } from "./agent-sessions.ts"
import { LOCAL_INLINE_COMMENTS_STORAGE_KEY, mergePersistedDrafts, sanitizePersistedThreads, useInlineCommentsStore } from "./inline-comments.ts"

beforeEach(() => {
  localStorage.removeItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)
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

test("composer drafts stay in memory, keep empty threads alive, and clear on save or remove", () => {
  const store = useInlineCommentsStore()
  const empty = store.createThread({
    sessionId: "s1",
    label: "plan.md · L1",
    uri: "deskfleet://comment/blocks/l1",
    quote: "@@ plan.md (L1) @@\n# Title",
    anchor: { kind: "blocks", targetKey: "t1", startIndex: 0, endIndex: 0, startLine: 1, endLine: 1 },
  })
  store.setComposerDraft(empty.id, { text: "Unsaved note", editingMessageId: null, replying: false })
  expect(store.discardIfEmpty("s1", empty.id)).toBe(false)
  expect(store.findThread("s1", empty.id)).toBeDefined()
  expect(store.pendingThreads("s1")).toHaveLength(0)
  expect(localStorage.getItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)).toBeNull()

  store.saveDraftBody("s1", empty.id, "Unsaved note")
  expect(store.composerDraft(empty.id)).toBeUndefined()
  expect(store.pendingThreads("s1").map(thread => thread.id)).toEqual([empty.id])

  store.setComposerDraft(empty.id, { text: "Follow-up", editingMessageId: "m1", replying: false })
  store.removeThread("s1", empty.id)
  expect(store.composerDraft(empty.id)).toBeUndefined()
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

test("sanitizePersistedThreads keeps only draft threads with bodies and moveSession relocates them", () => {
  const store = useInlineCommentsStore()
  const draft = store.createThread({
    sessionId: "draft-key",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan",
    quote: "@@ plan.md (L3) @@\nShip it.",
    body: "Add rollback note",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })
  store.createThread({
    sessionId: "draft-key",
    label: "plan.md · L1",
    uri: "deskfleet://comment/blocks/empty",
    quote: "@@ plan.md (L1) @@\n# Title",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 0, endIndex: 0, startLine: 1, endLine: 1 },
  })
  expect(JSON.parse(localStorage.getItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)!)).toEqual({
    "draft-key": [expect.objectContaining({ id: draft.id, status: "draft" })],
  })
  expect(sanitizePersistedThreads({
    "draft-key": store.threadsForSession("draft-key"),
    bad: [{ id: 1 }],
  })).toEqual({ "draft-key": [expect.objectContaining({ id: draft.id })] })

  const moved = store.moveSession("draft-key", "sess-created")
  expect(moved.map(thread => thread.sessionId)).toEqual(["sess-created", "sess-created"])
  expect(store.threadsForSession("draft-key")).toHaveLength(0)
  expect(store.pendingThreads("sess-created").map(thread => thread.id)).toEqual([draft.id])
})

test("mergePersistedDrafts keeps live submitted threads while syncing remote drafts", () => {
  const submitted = {
    id: "submitted",
    sessionId: "s1",
    label: "plan.md · L1",
    uri: "u1",
    quote: "q1",
    status: "submitted" as const,
    messages: [{ id: "m1", author: "user" as const, body: "Sent", createdAt: "2026-01-01T00:00:00.000Z" }],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    anchor: { kind: "blocks" as const, targetKey: "t1", startIndex: 0, endIndex: 0, startLine: 1, endLine: 1 },
  }
  const localDraft = {
    ...submitted,
    id: "draft-local",
    status: "draft" as const,
    messages: [{ id: "m2", author: "user" as const, body: "Local", createdAt: "2026-01-01T00:00:00.000Z" }],
    updatedAt: "2026-01-01T00:00:00.000Z",
  }
  const remoteDraft = {
    ...localDraft,
    id: "draft-remote",
    messages: [{ id: "m3", author: "user" as const, body: "Remote", createdAt: "2026-01-01T00:01:00.000Z" }],
    updatedAt: "2026-01-01T00:01:00.000Z",
  }
  const merged = mergePersistedDrafts(
    { s1: [submitted, localDraft] },
    { s1: [remoteDraft] },
  )
  expect(merged.s1?.map(thread => thread.id).sort()).toEqual(["draft-remote", "submitted"])

  // Storage key removed: drop all persistable drafts, keep live submitted threads.
  const cleared = mergePersistedDrafts({ s1: [submitted, localDraft] }, {}, { cleared: true })
  expect(cleared.s1?.map(thread => thread.id)).toEqual(["submitted"])

  // Empty tombstone for a session drops that session's drafts only.
  const tombstoned = mergePersistedDrafts(
    { s1: [submitted, localDraft] },
    { s1: [] },
  )
  expect(tombstoned.s1?.map(thread => thread.id)).toEqual(["submitted"])

  // Partial peer writes must not erase drafts for sessions they omit.
  const otherSessionOnly = mergePersistedDrafts(
    { s1: [submitted, localDraft] },
    { s2: [remoteDraft] },
  )
  expect(otherSessionOnly.s1?.map(thread => thread.id).sort()).toEqual(["draft-local", "submitted"])
  expect(otherSessionOnly.s2?.map(thread => thread.id)).toEqual(["draft-remote"])
})

test("clearing the last draft for a session writes a tombstone so peers observe the deletion", () => {
  const store = useInlineCommentsStore()
  const first = store.createThread({
    sessionId: "s1",
    label: "plan.md · L1",
    uri: "u1",
    quote: "q1",
    body: "Keep me",
    anchor: { kind: "blocks", targetKey: "t1", startIndex: 0, endIndex: 0, startLine: 1, endLine: 1 },
  })
  const second = store.createThread({
    sessionId: "s2",
    label: "plan.md · L2",
    uri: "u2",
    quote: "q2",
    body: "Delete me",
    anchor: { kind: "blocks", targetKey: "t2", startIndex: 1, endIndex: 1, startLine: 2, endLine: 2 },
  })
  store.removeThread("s2", second.id)
  expect(JSON.parse(localStorage.getItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)!)).toEqual({
    s1: [expect.objectContaining({ id: first.id })],
    s2: [],
  })
  expect(sanitizePersistedThreads(
    JSON.parse(localStorage.getItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)!),
    { keepTombstones: true },
  )).toEqual({
    s1: [expect.objectContaining({ id: first.id })],
    s2: [],
  })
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

test("createAndSubmit relocates pending draft threads onto the new Session and includes them in the first turn", async () => {
  const pinia = createPinia()
  setActivePinia(pinia)
  const agents = useAgentSessionsStore(pinia)
  const comments = useInlineCommentsStore(pinia)
  comments.createThread({
    sessionId: "workspace:ws-1",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan",
    quote: "@@ plan.md (L3) @@\nShip it.",
    body: "Mention canary",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })
  agents.drafts["workspace:ws-1"] = "Ship the plan"

  let api!: ReturnType<typeof useSessionDraft>
  const Harness = defineComponent({
    setup() {
      api = useSessionDraft(() => "workspace:ws-1", () => ({ kind: "local" }))
      return () => null
    },
  })
  const wrapper = mount(Harness, { global: { plugins: [pinia] } })
  try {
    const submitSpy = vi.spyOn(agents, "submit").mockResolvedValue(undefined as never)
    await api.createAndSubmit({
      machineId: "machine-1",
      create: async () => ({ id: "sess-new", provider: "test", lifecycle: "ready" }),
    })
    expect(comments.threadsForSession("workspace:ws-1")).toHaveLength(0)
    expect(comments.findThread("sess-new", comments.threadsForSession("sess-new")[0]!.id)?.status).toBe("submitted")
    expect(submitSpy).toHaveBeenCalledWith(
      "sess-new",
      expect.arrayContaining([
        expect.objectContaining({
          type: "resource",
          resource: expect.objectContaining({ text: expect.stringContaining("Mention canary") }),
        }),
        expect.objectContaining({ type: "text", text: "Ship the plan" }),
      ]),
      "backlog",
      undefined,
      "Ship the plan",
      { mentions: [], attachmentIds: [] },
    )
  } finally {
    wrapper.unmount()
  }
})
