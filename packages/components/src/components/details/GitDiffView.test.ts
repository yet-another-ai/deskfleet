import { afterEach, expect, test, vi } from "vitest"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, setActivePinia } from "pinia"
import { nextTick } from "vue"
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { i18n } from "../../i18n"
import { commentThreadsToBlocks } from "../../services/inline-comments.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions"
import { LOCAL_INLINE_COMMENTS_STORAGE_KEY, useInlineCommentsStore } from "../../stores/inline-comments.ts"
import { agentInput } from "../../test/agent.ts"
import AgentUserMessage from "../session/AgentUserMessage.vue"
import GitDiffView from "./GitDiffView.vue"
import { buildGitDiffBundle, type GitDiffBundle, type GitDiffSource } from "./git-diff-bundle.ts"
import { buildDiffThreadExtendData, buildDiffThreadInput, diffLineWidgetAnchor, findDiffThreadForSelection, formatDiffSelectionLabel, indexDiffLines, isCommentableDiffLine, normalizeDiffSelection, parseGitDiffLines, prepareGitDiff, selectedDiffThreadIndices } from "./git-diff-lines"

const PATCH = [
  "diff --git a/src/app.ts b/src/app.ts", "index 1111111..2222222 100644", "--- a/src/app.ts", "+++ b/src/app.ts",
  "@@ -1,4 +1,5 @@", " const a = 1", "-const b = 2", "+const b = 20", "+const c = 30", " const d = 4",
  "@@ -10,2 +11,3 @@", " const x = 10", "+const y = 20",
].join("\n")

const makeDiff = (overrides: Partial<GitFileDiff> = {}): GitFileDiff => ({
  sessionId: "sess-1", repositoryId: "repo-1", path: "src/app.ts", kind: "unstaged", patch: PATCH, truncated: false, binary: false, ...overrides,
})

let wrapper: ReturnType<typeof mount> | null = null
let messageWrapper: ReturnType<typeof mount> | null = null
let host: HTMLElement | null = null
afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  messageWrapper?.unmount()
  messageWrapper = null
  host?.remove()
  host = null
  pendingCommentLocate.value = null
  localStorage.removeItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)
  vi.restoreAllMocks()
})

async function mountDiff(
  overrides: Partial<InstanceType<typeof GitDiffView>["$props"]> = {},
  seed?: (context: { comments: ReturnType<typeof useInlineCommentsStore>; agents: ReturnType<typeof useAgentSessionsStore> }) => void,
) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const agents = useAgentSessionsStore(pinia)
  const comments = useInlineCommentsStore(pinia)
  seed?.({ comments, agents })
  host = document.createElement("div")
  host.innerHTML = '<textarea data-composer-input></textarea>'
  document.body.appendChild(host)
  const diffHost = document.createElement("div")
  host.appendChild(diffHost)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(() => ({
    x: 0, y: 0, top: 0, left: 0, right: 800, bottom: 20, width: 800, height: 20, toJSON: () => ({}),
  }) as DOMRect)
  wrapper = mount(GitDiffView, {
    attachTo: diffHost,
    props: { diff: makeDiff(), loading: false, error: null, connected: true, ...overrides },
    global: { plugins: [pinia, i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } },
  })
  await flushPromises()
  await nextTick()
  return { wrapper, comments, agents, textarea: host.querySelector<HTMLTextAreaElement>("[data-composer-input]")! }
}

test("selection helpers filter non-commentable lines, build thread inputs, and submit ACP resource blocks", async () => {
  const lines = parseGitDiffLines(PATCH)
  expect([isCommentableDiffLine(lines[0]), isCommentableDiffLine(lines[4]), isCommentableDiffLine(lines[7])]).toEqual([false, false, true])
  const indexes = indexDiffLines(lines)
  expect(indexes.old.get(3)).toBe(9)
  expect(indexes.new.get(3)).toBe(8)
  expect(indexes.new.get(12)).toBe(12)
  const prepared = prepareGitDiff(PATCH)
  expect(prepared.metadata).toEqual([])
  expect(prepared.patch).toMatch(/^--- a\/file\n\+\+\+ b\/file\n@@ -1,4 \+1,5 @@/u)
  expect(prepared.patch).not.toContain("diff --git")
  expect(prepared.patch).not.toContain("index 1111111")
  expect(normalizeDiffSelection(lines, 3, 7)).toBeNull()
  expect(normalizeDiffSelection(lines, 7, 3)).toEqual({ startIndex: 5, endIndex: 7 })
  expect(diffLineWidgetAnchor(lines, 7)).toEqual({ side: "new", lineNumber: 2 })
  expect(diffLineWidgetAnchor(lines, 6)).toEqual({ side: "old", lineNumber: 2 })
  expect(diffLineWidgetAnchor(lines, 9)).toEqual({ side: "new", lineNumber: 4 })
  expect(diffLineWidgetAnchor([], 0)).toBeNull()
  expect(formatDiffSelectionLabel(lines, { startIndex: 7, endIndex: 7 })).toBe("L2")
  expect(formatDiffSelectionLabel(parseGitDiffLines("@@ -5,3 +5,1 @@\n-a\n-b\n c"), { startIndex: 1, endIndex: 2 })).toBe("L5-L6")

  const input = buildDiffThreadInput(makeDiff({ path: "src/my file.ts" }), lines, { startIndex: 6, endIndex: 12 })
  const expectedUri = `deskfleet://git-diff/repo-1/${encodeURIComponent("src/my file.ts · L2-L12")}`
  expect(input).toMatchObject({
    sessionId: "sess-1",
    label: "src/my file.ts · L2-L12",
    uri: expectedUri,
    anchor: {
      kind: "lines",
      targetKey: "git-diff:repo-1:unstaged:src/my file.ts",
      origin: { kind: "git-diff", repositoryId: "repo-1", path: "src/my file.ts", changeKind: "unstaged" },
      startIndex: 6,
      endIndex: 12,
    },
  })
  expect(input.quote).toContain("@@ src/my file.ts (unstaged, L2-L12) @@")
  expect(input.quote).not.toContain("@@ -10,2 +11,3 @@")

  const pinia = createPinia()
  setActivePinia(pinia)
  const comments = useInlineCommentsStore(pinia)
  const thread = comments.createThread({ ...input, body: "Split this" })
  const blocks = commentThreadsToBlocks([thread])
  expect(blocks).toEqual([{
    type: "resource",
    resource: {
      uri: expectedUri,
      mimeType: "text/plain",
      text: `${input.quote}\n\nComment:\nSplit this`,
    },
  }])
  const diff = makeDiff({ path: "src/my file.ts" })
  expect(selectedDiffThreadIndices([thread], diff, lines.length).size).toBe(7)
  comments.resolveThread("sess-1", thread.id)
  expect(selectedDiffThreadIndices([comments.findThread("sess-1", thread.id)!], diff, lines.length).size).toBe(0)

  messageWrapper = mount(AgentUserMessage, { props: { input: agentInput({ content: blocks }) }, global: { plugins: [i18n] } })
  expect(messageWrapper.text()).toContain("Split this")
  await messageWrapper.get("[data-pasted-resource] button").trigger("click")
  expect(messageWrapper.text()).toContain("@@ src/my file.ts (unstaged, L2-L12) @@")
})

test("clicking a line opens and focuses an inline foundation thread without touching the composer", async () => {
  const { wrapper, comments, agents, textarea } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[2]!.trigger("click")
  await flushPromises()

  const threads = comments.threadsForSession("sess-1")
  expect(threads).toHaveLength(1)
  expect(threads[0]).toMatchObject({
    label: "src/app.ts · L2",
    status: "draft",
    messages: [],
    anchor: {
      kind: "lines",
      targetKey: "git-diff:repo-1:unstaged:src/app.ts",
      origin: { kind: "git-diff", repositoryId: "repo-1", path: "src/app.ts", changeKind: "unstaged" },
      startIndex: 7,
      endIndex: 7,
    },
  })
  expect(agents.draftAttachments["sess-1"]).toBeUndefined()
  const input = wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]")
  expect(document.activeElement).toBe(input.element)
  expect(document.activeElement).not.toBe(textarea)
  expect(input.element.closest("tr")?.previousElementSibling?.textContent).toContain("const b = 20")

  await input.setValue("Keep the original name")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")[0]?.messages[0]?.body).toBe("Keep the original name")
  expect(comments.pendingThreads("sess-1")).toHaveLength(1)
  expect(wrapper.find("[data-inline-comment-input]").exists()).toBe(false)
  expect(wrapper.get("[data-inline-comment-body]").text()).toContain("Keep the original name")
})

test("unsaved composer drafts survive Unified to Split remounts and line clicks", async () => {
  const { wrapper, comments } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[2]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Keep the unsaved note")
  expect(comments.threadsForSession("sess-1")[0]?.messages).toEqual([])

  await wrapper.setProps({ viewMode: "split" })
  await flushPromises()
  expect(wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").element.value).toBe("Keep the unsaved note")
  expect(comments.threadsForSession("sess-1")).toHaveLength(1)

  const splitButtons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await splitButtons[6]!.trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(2)
  expect(wrapper.findAll("[data-inline-comment-input]").some(input => (input.element as HTMLTextAreaElement).value === "Keep the unsaved note")).toBe(true)
})

test("anchors threads under deleted lines on the old side and discards empty drafts on cancel", async () => {
  const { wrapper, comments } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[1]!.trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1").map(thread => thread.label)).toEqual(["src/app.ts · L2"])
  expect(wrapper.get("[data-inline-comment-input]").element.closest("tr")?.previousElementSibling?.textContent).toContain("const b = 2")
  expect(wrapper.findAll("tr[data-state='extend']")).toHaveLength(1)

  await wrapper.get("[data-inline-comment-cancel]").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(0)
  expect(wrapper.find("[data-inline-comment-thread]").exists()).toBe(false)
})

test("reopening a saved comment activates the existing thread instead of duplicating it, and keeps both thread widgets visible", async () => {
  const { wrapper, comments } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[2]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("First note")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  const first = comments.threadsForSession("sess-1")[0]!

  await buttons[6]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Second note")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(2)
  expect(wrapper.findAll("[data-git-inline-comment]")).toHaveLength(2)
  expect(wrapper.findAll("[data-inline-comment-body]").map(node => node.text())).toEqual(expect.arrayContaining(["First note", "Second note"]))

  await buttons[2]!.trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(2)
  expect(comments.activeThreadId).toBe(first.id)
  expect(wrapper.find(`[data-thread-id="${first.id}"]`).exists()).toBe(true)
})

test("commentable=false keeps historical diffs from binding or mutating shared threads", async () => {
  const lines = parseGitDiffLines(PATCH)
  const input = buildDiffThreadInput(makeDiff({ kind: "branch" }), lines, { startIndex: 7, endIndex: 7 })
  const { wrapper, comments } = await mountDiff({
    diff: makeDiff({ kind: "branch" }),
    commentable: false,
  }, ({ comments }) => {
    comments.createThread({ ...input, body: "Branch review note" })
  })
  expect(comments.threadsForSession("sess-1")).toHaveLength(1)
  expect(wrapper.find("[data-git-inline-comment]").exists()).toBe(false)
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[2]!.trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(1)
  expect(wrapper.find("[data-inline-comment-input]").exists()).toBe(false)
})

test("disconnected diffs keep existing threads editable without creating new ones", async () => {
  const lines = parseGitDiffLines(PATCH)
  const input = buildDiffThreadInput(makeDiff(), lines, { startIndex: 7, endIndex: 7 })
  const { wrapper, comments } = await mountDiff({ connected: false }, ({ comments }) => {
    comments.createThread({ ...input, body: "Stale note" })
  })
  expect(wrapper.find("[data-git-inline-comment]").exists()).toBe(true)
  expect(wrapper.text()).toContain("Stale note")

  await wrapper.get("[data-inline-comment-edit]").trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Updated while paused")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")[0]?.messages[0]?.body).toBe("Updated while paused")

  const before = comments.threadsForSession("sess-1").length
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[6]!.trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(before)
})

test("findDiffThreadForSelection matches saved threads and buildDiffThreadExtendData groups by line", () => {
  const lines = parseGitDiffLines(PATCH)
  const first = {
    id: "t1",
    sessionId: "sess-1",
    label: "src/app.ts · L2",
    uri: "u1",
    quote: "q1",
    status: "draft" as const,
    messages: [{ id: "m1", author: "user" as const, body: "Saved", createdAt: "2026-01-01T00:00:00.000Z" }],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    anchor: { kind: "lines" as const, targetKey: "git-diff:repo-1:unstaged:src/app.ts", startIndex: 7, endIndex: 7 },
  }
  const second = {
    ...first,
    id: "t2",
    label: "src/app.ts · L12",
    messages: [],
    anchor: { kind: "lines" as const, targetKey: "git-diff:repo-1:unstaged:src/app.ts", startIndex: 12, endIndex: 12 },
  }
  expect(findDiffThreadForSelection([first, second], { startIndex: 7, endIndex: 7 })?.id).toBe("t1")
  expect(findDiffThreadForSelection([first], { startIndex: 9, endIndex: 9 })).toBeUndefined()
  const extend = buildDiffThreadExtendData([first, second], lines)
  expect(Object.keys(extend.newFile ?? {})).toEqual(expect.arrayContaining(["2", "12"]))
  expect(extend.newFile?.["2"]?.data.threads.map(thread => thread.id)).toEqual(["t1"])
})

test("drag ranges and Shift-click create independent foundation threads", async () => {
  const { wrapper, comments } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[0]!.trigger("pointerdown", { button: 0 })
  await buttons[4]!.trigger("pointerenter")
  window.dispatchEvent(new PointerEvent("pointerup"))
  await flushPromises()

  let threads = comments.threadsForSession("sess-1")
  expect(threads).toHaveLength(1)
  expect(threads[0]).toMatchObject({ label: "src/app.ts · L1-L4" })
  expect(threads[0]!.anchor).toMatchObject({ kind: "lines", startIndex: 5, endIndex: 9 })
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Check the whole block")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()

  await buttons[6]!.trigger("click", { shiftKey: true })
  await flushPromises()
  threads = comments.threadsForSession("sess-1")
  expect(threads).toHaveLength(2)
  expect(threads[1]).toMatchObject({ label: "src/app.ts · L4-L12" })
  expect(threads[1]!.anchor).toMatchObject({ kind: "lines", startIndex: 9, endIndex: 12 })
  expect(comments.pendingThreads("sess-1")).toHaveLength(1)
})

test("thread delete and resolve controls update the foundation store", async () => {
  const { wrapper, comments } = await mountDiff()
  const buttons = wrapper.findAll("td.diff-line-num, td.diff-line-old-num, td.diff-line-new-num")
  await buttons[2]!.trigger("click")
  await flushPromises()
  await wrapper.get<HTMLTextAreaElement>("[data-inline-comment-input]").setValue("Tighten this branch")
  await wrapper.get("[data-inline-comment-save]").trigger("click")
  await flushPromises()

  const thread = comments.threadsForSession("sess-1")[0]!
  comments.markSubmitted("sess-1", [thread.id])
  await flushPromises()
  await wrapper.get("[data-inline-comment-resolve]").trigger("click")
  await flushPromises()
  expect(comments.findThread("sess-1", thread.id)?.status).toBe("resolved")
  expect(wrapper.find("[data-inline-comment-resolve]").exists()).toBe(false)

  await wrapper.get("[data-inline-comment-delete]").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1")).toHaveLength(0)
  expect(wrapper.find("[data-git-inline-comment]").exists()).toBe(false)
})

test("identical patches in sibling repositories keep separate widgets, selections and ACP resources", async () => {
  const lines = parseGitDiffLines(PATCH)
  const selection = { startIndex: 7, endIndex: 7 }
  const left = buildDiffThreadInput(makeDiff(), lines, selection)
  const rightDiff = makeDiff({ repositoryId: "repo-2" })
  const right = buildDiffThreadInput(rightDiff, lines, selection)
  const { wrapper, comments } = await mountDiff({}, ({ comments }) => {
    comments.createThread({ ...left, body: "Left only" })
  })
  const threads = comments.pendingThreads("sess-1")
  expect(wrapper.get("[data-inline-comment-body]").text()).toContain("Left only")
  expect(selectedDiffThreadIndices(threads, rightDiff, lines.length).size).toBe(0)
  await wrapper.setProps({ diff: rightDiff })
  await flushPromises()
  expect(wrapper.find("[data-inline-comment-thread]").exists()).toBe(false)
  const other = comments.createThread({ ...right, body: "Left only" })
  expect(commentThreadsToBlocks(threads)).not.toEqual(commentThreadsToBlocks([other]))
})

test("locates and opens a thread when its diff mounts", async () => {
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const lines = parseGitDiffLines(PATCH)
  const input = buildDiffThreadInput(makeDiff(), lines, { startIndex: 7, endIndex: 7 })
  const { wrapper, comments } = await mountDiff({}, ({ comments }) => {
    const thread = comments.createThread({ ...input, body: "Locate this note" })
    comments.activeThreadId = null
    pendingCommentLocate.value = { seq: 3, id: thread.id, sessionId: "sess-1", comment: thread.anchor }
  })
  await flushPromises()
  await nextTick()
  const thread = comments.threadsForSession("sess-1")[0]!
  expect(comments.activeThreadId).toBe(thread.id)
  expect(wrapper.get("[data-inline-comment-thread]").attributes("data-thread-id")).toBe(thread.id)
  expect(wrapper.get("[data-inline-comment-body]").text()).toContain("Locate this note")
  expect(scroll).toHaveBeenCalled()
  expect(pendingCommentLocate.value).toBeNull()
})

test("uses the Shiki diff renderer, strips patch headers, preserves metadata and intra-line highlights", async () => {
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "old mode 100644",
    "new mode 100755",
    "index 1111111..2222222",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -1,2 +1,2 @@",
    "-const answer = 41",
    "+const answer = 42",
    "\\ No newline at end of file",
  ].join("\n")
  const { wrapper, comments } = await mountDiff({ diff: makeDiff({ patch }) })
  expect(wrapper.get(".diff-tailwindcss-wrapper").attributes("data-highlighter")).toBe("shiki")
  expect(wrapper.find(".unified-diff-view").exists()).toBe(true)
  expect(wrapper.get("[data-git-diff-metadata]").text()).toContain("old mode 100644")
  expect(wrapper.get("[data-git-diff-metadata]").text()).toContain("new mode 100755")
  expect(wrapper.find("[data-git-diff-metadata]").text()).not.toContain("diff --git")
  expect(wrapper.find("[data-git-diff-metadata]").text()).not.toContain("index 1111111")
  expect(wrapper.find("[data-git-diff-metadata]").text()).not.toContain("--- a/src/app.ts")
  expect(wrapper.find("[data-git-diff-metadata]").text()).not.toContain("+++ b/src/app.ts")
  expect(wrapper.findAll("[data-diff-highlight]").length).toBeGreaterThan(0)
  expect(wrapper.get("[data-git-diff-metadata]").text()).toContain("\\ No newline at end of file")
  expect(wrapper.findAll(".diff-line-content-operator").every(marker => marker.classes().includes("select-none"))).toBe(true)
  expect(wrapper.findAll(".diff-line-syntax-raw").map(node => node.text())).toContain("const answer = 42")

  await wrapper.setProps({ wrap: true })
  await flushPromises()
  expect(wrapper.find(".unified-diff-view-wrap").exists()).toBe(true)
  await wrapper.setProps({ viewMode: "split" })
  await flushPromises()
  expect(wrapper.find(".split-diff-view").exists()).toBe(true)
  expect(wrapper.find(".unified-diff-view").exists()).toBe(false)
  const added = wrapper.findAll("tr[data-line]").find(row => row.find('.diff-line-content-operator[data-operator="+"]').exists())
  expect(added).toBeDefined()
  await added!.find("td.diff-line-new-num, td.diff-line-num").trigger("click")
  await flushPromises()
  expect(comments.threadsForSession("sess-1").map(thread => thread.label)).toEqual(["src/app.ts · L1"])
  expect(wrapper.find("[data-inline-comment-thread]").exists()).toBe(true)
})

test("renders built-in hunk context expansion controls when file content is available and notes truncated context", async () => {
  const before = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`)
  const after = before.map((line, index) => index === 5 ? "line six changed" : line)
  const patch = [
    "diff --git a/src/app.ts b/src/app.ts",
    "--- a/src/app.ts",
    "+++ b/src/app.ts",
    "@@ -5,3 +5,3 @@",
    " line 5",
    "-line 6",
    "+line six changed",
    " line 7",
  ].join("\n")
  const { wrapper } = await mountDiff({
    diff: makeDiff({ patch, oldContent: `${before.join("\n")}\n`, newContent: `${after.join("\n")}\n` }),
  })
  expect(wrapper.text()).not.toContain("line 1\n")
  const expandUp = wrapper.find('button[data-title="Expand Up"]')
  const expandDown = wrapper.find('button[data-title="Expand Down"]')
  expect(expandUp.exists() || expandDown.exists()).toBe(true)
  if (expandUp.exists()) await expandUp.trigger("click")
  else await expandDown.trigger("click")
  await flushPromises()
  expect(wrapper.text()).toMatch(/line (1|12)/u)

  await wrapper.setProps({ diff: makeDiff({ contextTruncated: true }) })
  await flushPromises()
  expect(wrapper.get("[data-git-context-truncated]").text()).toContain("too large to expand surrounding context lines")
})

test("bare GitDiffView folds lockfiles and >120-line patches by default and offloads rendering to a lazy worker", async () => {
  class StubWorker {
    static instances: StubWorker[] = []
    onmessage!: (event: MessageEvent<GitDiffBundle | null>) => void
    onerror!: () => void
    terminate = vi.fn()
    constructor() { StubWorker.instances.push(this) }
    postMessage(source: GitDiffSource) {
      this.onmessage(new MessageEvent("message", { data: structuredClone(buildGitDiffBundle(structuredClone(source))) }))
    }
  }
  vi.stubGlobal("Worker", StubWorker)
  try {
    const { wrapper } = await mountDiff({
      diff: makeDiff({ path: "pnpm-lock.yaml", patch: "@@ -1 +1 @@\n-lockfileVersion: '6.0'\n+lockfileVersion: '9.0'\n" }),
    })
    expect(wrapper.get("[data-git-diff-prompt]").text()).toContain("lockfile diff hidden")
    expect(StubWorker.instances).toHaveLength(0)

    await wrapper.get("[data-git-load-diff]").trigger("click")
    await flushPromises()
    expect(wrapper.find("[data-git-diff-prompt]").exists()).toBe(false)
    expect(StubWorker.instances).toHaveLength(1)
    expect(wrapper.text()).toContain("lockfileVersion: '9.0'")

    // Switching to another file with >120 patch lines automatically re-folds without extra props.
    const bigPatch = ["@@ -1,2 +1,140 @@", ...Array.from({ length: 140 }, (_, i) => `+export const v${i} = ${i}`)].join("\n")
    await wrapper.setProps({ diff: makeDiff({ path: "src/huge.ts", patch: bigPatch }) })
    await flushPromises()
    expect(wrapper.get("[data-git-diff-prompt]").text()).toContain("Large diff hidden")
  } finally {
    vi.unstubAllGlobals()
  }
})
