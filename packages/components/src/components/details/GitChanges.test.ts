import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia } from "pinia"
import { computed, nextTick, ref, shallowRef, toValue, type MaybeRefOrGetter } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GitChangesMode, GitFileChange, GitFileDiff, GitStatusSnapshot } from "@deskfleet/protocol/git"
import { pendingCommentLocate } from "../../composables/useInlineComments.ts"
import { commentThreadsToBlocks } from "../../services/inline-comments.ts"
import { gitDiffCardKey, type GitDiffCard } from "./git-diff-card.ts"
import { i18n } from "../../i18n/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { LOCAL_INLINE_COMMENTS_STORAGE_KEY, useInlineCommentsStore } from "../../stores/inline-comments.ts"
import GitChanges from "./GitChanges.vue"
import GitChangesToolbar from "./GitChangesToolbar.vue"

const { openResourceFromAction } = vi.hoisted(() => ({ openResourceFromAction: vi.fn(() => true) }))
vi.mock("../../stores/previews.ts", () => ({ usePreviewActions: () => ({ openResourceFromAction }) }))

const connected = ref(true)
let activeMode: MaybeRefOrGetter<GitChangesMode> | undefined
let activeOptions: { ignoreWhitespace?: MaybeRefOrGetter<boolean>; includeContext?: MaybeRefOrGetter<boolean> } | undefined
const state = {
  snapshot: shallowRef<GitStatusSnapshot | null>(null), loading: ref(false), error: ref<string | null>(null), connected: computed(() => connected.value),
  cards: shallowRef(new Map<string, GitDiffCard>()),
  changes: computed(() => {
    let additions = 0, deletions = 0, files = 0
    for (const repository of state.snapshot.value?.repositories ?? []) {
      if (repository.error) continue
      for (const change of repository.changes) {
        additions += change.additions ?? 0
        deletions += change.deletions ?? 0
        files++
      }
    }
    return { additions, deletions, files }
  }),
  refresh: vi.fn(async () => {}), expand: vi.fn(), collapse: vi.fn(),
}
vi.mock("../../composables/useSessionGit.ts", () => ({
  useSessionGit: (_sessionId: MaybeRefOrGetter<string>, _enabled: MaybeRefOrGetter<boolean>, mode?: MaybeRefOrGetter<GitChangesMode>, options?: { ignoreWhitespace?: MaybeRefOrGetter<boolean>; includeContext?: MaybeRefOrGetter<boolean> }) => {
    activeMode = mode
    activeOptions = options
    return state
  },
}))
const wrappers: VueWrapper[] = []
const global = { plugins: [i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } }
const change = (options: Partial<GitFileChange> = {}): GitFileChange => ({ path: "src/app.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 1, ...options })
const patch = [
  "diff --git a/src/app.ts b/src/app.ts", "--- a/src/app.ts", "+++ b/src/app.ts", "@@ -2,2 +2,3 @@",
  " same", "-previous", "+<script>alert('content')</script>", "+next", "@@ -10 +11 @@", "--- old", "+++ new", "",
].join("\n")
const fileDiff = (options: Partial<GitFileDiff> = {}): GitFileDiff => ({ sessionId: "11", repositoryId: "repo", path: "src/app.ts", kind: "unstaged", patch, binary: false, truncated: false, ...options })
function storeCard(diff: GitFileDiff | null, options: { loading?: boolean; error?: string | null } = {}): void {
  const next = new Map(state.cards.value)
  if (!diff) { state.cards.value = next; return }
  next.set(gitDiffCardKey(diff.repositoryId, diff.path, diff.kind), { request: diff, diff, loading: options.loading ?? false, error: options.error ?? null })
  state.cards.value = next
}
function panel(enabled = true): VueWrapper {
  const view = mount(GitChanges, { props: { sessionId: "11", enabled }, global }); wrappers.push(view); return view
}
async function inlineDiff(options: { diff?: GitFileDiff | null; loading?: boolean; error?: string | null; diffError?: string | null; connected?: boolean } = {}): Promise<VueWrapper> {
  const diff = options.diff === undefined ? fileDiff() : options.diff
  if (!state.snapshot.value && diff) {
    state.snapshot.value = { sessionId: "11", repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ path: diff.path, kind: diff.kind })] }], directories: [] }
  }
  if (diff) storeCard(diff, { loading: options.loading, error: options.diffError })
  state.error.value = options.error ?? null
  if (options.connected !== undefined) connected.value = options.connected
  const view = panel()
  const button = view.get(`[data-git-cards] button[data-git-path="${diff?.path ?? "src/app.ts"}"][data-git-kind="${diff?.kind ?? "unstaged"}"]`)
  if (button.attributes("aria-expanded") !== "true") await button.trigger("click")
  await flushPromises()
  return view
}
beforeEach(() => {
  connected.value = true
  activeMode = undefined
  activeOptions = undefined
  state.snapshot.value = null; state.loading.value = false; state.error.value = null
  state.cards.value = new Map()
  state.refresh.mockClear(); state.expand.mockClear(); state.collapse.mockClear()
  openResourceFromAction.mockClear()
})
afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  pendingCommentLocate.value = null
  localStorage.removeItem(LOCAL_INLINE_COMMENTS_STORAGE_KEY)
})

test("lists each checkout once, separates staged and unstaged versions, and expands each diff card", async () => {
  const staged = change({ kind: "staged", additions: 1, deletions: 0 })
  const unstaged = change()
  state.snapshot.value = {
    sessionId: "11",
    repositories: [
      { id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [staged, unstaged, change({ path: "new.txt", kind: "untracked", status: "untracked" })] },
      { id: "other", root: "/code/other", branch: null, head: "123456789012", changes: [] },
    ],
    directories: [{ path: "/code/repo/src", repositoryId: "repo" }, { path: "/code/repo/test", repositoryId: "repo" }, { path: "/notes", repositoryId: null }],
  }
  const view = panel()
  expect(view.findAll("[data-repository]")).toHaveLength(2)
  expect(view.get('[data-kind="staged"]').text()).toContain("Staged")
  expect(view.get('[data-kind="unstaged"]').text()).toContain("+2")
  expect(view.get('[data-kind="unstaged"]').text()).toContain("−1")
  expect(view.get('[data-kind="untracked"]').text()).toContain("new.txt")
  expect(view.text()).toContain("Detached HEAD12345678")
  expect(view.text()).toContain("No changes")
  expect(view.text()).toContain("Not a Git checkout")
  expect(view.findAll("[data-git-cards] article")).toHaveLength(3)
  expect(view.findAll("[data-git-diff]")).toHaveLength(3)
  expect(state.expand).not.toHaveBeenCalled()
  await view.get('[data-kind="staged"]').get('button[aria-label="Hide diff for src/app.ts"]').trigger("click")
  expect(state.collapse).toHaveBeenLastCalledWith("repo", "src/app.ts", "staged")
  expect(view.get('[data-kind="staged"]').get("button").attributes("aria-expanded")).toBe("false")
  await view.get('[data-kind="staged"]').get('button[aria-label="Show diff for src/app.ts"]').trigger("click")
  expect(state.expand).toHaveBeenLastCalledWith("repo", staged)
  expect(view.get('[data-kind="staged"]').get("button").attributes("aria-expanded")).toBe("true")
  expect(view.get('[data-kind="unstaged"]').get("button").attributes("aria-expanded")).toBe("true")
})

test("shows unavailable, initial load, per-directory failure and stale state without calling it clean", async () => {
  const view = panel(false)
  expect(view.text()).toContain("when this machine is online")
  expect(view.find('button[aria-label="Refresh Git changes"]').exists()).toBe(false)
  state.loading.value = true
  await view.setProps({ enabled: true })
  expect(view.text()).toContain("Loading Git changes")
  state.loading.value = false
  state.snapshot.value = { sessionId: "11", repositories: [{ id: "repo", root: "/code/repo", branch: "new", head: null, changes: [], error: "Git failed" }], directories: [{ path: "/missing", repositoryId: null, error: "Directory missing" }] }
  state.error.value = "Connection unavailable"
  connected.value = false
  await view.vm.$nextTick()
  expect(view.text()).toContain("Live updates paused")
  expect(view.text()).toContain("Showing the last loaded changes")
  expect(view.text()).toContain("No commits yet")
  expect(view.text()).toContain("Git failed")
  expect(view.text()).toContain("Directory missing")
  expect(view.text()).not.toContain("No changes")
  expect(view.text()).not.toContain("Not a Git checkout")
  await view.get('button[aria-label="Refresh Git changes"]').trigger("click")
  expect(state.refresh).toHaveBeenCalledOnce()
})

test("renders the selected diff inline, without a dialog, and closes it from the patch", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const view = await inlineDiff()
  expect(view.find("[role=dialog]").exists()).toBe(false)
  expect(view.find("script").exists()).toBe(false)
  const preview = view.get("[data-git-diff]")
  expect(preview.attributes("data-git-path")).toBe("src/app.ts")
  expect(preview.text()).toContain("<script>alert('content')</script>")
  const rows = preview.findAll("tr[data-line]")
  const removed = rows.filter(row => row.find('[data-operator="-"]').exists())
  expect(removed).toHaveLength(2)
  expect(removed[0]!.get("[data-line-old-num]").text()).toBe("3")
  expect(removed[1]!.get("[data-line-old-num]").text()).toBe("10")
  expect(removed[1]!.get(".diff-line-syntax-raw").text()).toBe("-- old")
  const added = rows.filter(row => row.find('[data-operator="+"]').exists())
  expect(added).toHaveLength(3)
  expect(added[0]!.get("[data-line-new-num]").text()).toBe("3")
  expect(added[2]!.get("[data-line-new-num]").text()).toBe("11")
  storeCard(fileDiff({ patch: patch.replace("previous", "updated previous") }))
  await view.vm.$nextTick()
  expect(view.text()).toContain("updated previous")
  expect(preview.get("button").attributes("aria-expanded")).toBe("true")
  await preview.get("button").trigger("click")
  expect(state.collapse).toHaveBeenCalledWith("repo", "src/app.ts", "unstaged")
  expect(view.find("[data-git-diff]").exists()).toBe(false)
})

test("explains binary and truncated diffs and keeps stale content visible on failure", async () => {
  const view = await inlineDiff({ diff: fileDiff({ binary: true, patch: "Binary files differ" }) })
  expect(view.find("[role=dialog]").exists()).toBe(false)
  expect(view.text()).toContain("Binary file changed")
  expect(view.find(".git-diff-content").exists()).toBe(false)
  storeCard(fileDiff({ truncated: true }))
  state.error.value = "Read failed"
  connected.value = false
  await view.vm.$nextTick()
  expect(view.text()).toContain("Only the first part is shown")
  expect(view.text()).toContain("Read failed")
  expect(view.text()).toContain("Live updates paused")
  expect(view.text()).toContain("Showing the last loaded changes")
  expect(view.find(".git-diff-content").exists()).toBe(true)
  await view.get('button[aria-label="Refresh Git changes"]').trigger("click")
  expect(state.refresh).toHaveBeenCalledOnce()
  storeCard(fileDiff({ patch: "" }))
  state.error.value = null
  connected.value = true
  await view.vm.$nextTick()
  expect(view.text()).toContain("No changes remain in this diff")
})

test("keeps the file tree collapsed until toggled, then jumps to that file's diff card", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{
      id: "repo",
      root: "/code/repo",
      branch: "main",
      head: "abcdef123456",
      changes: [
        change({ path: "src/app.ts" }),
        change({ path: "src/lib/util.ts", additions: 4, deletions: 0 }),
        change({ path: "new.txt", kind: "untracked", status: "untracked", additions: 1, deletions: 0 }),
        change({ path: "src/app.ts", kind: "staged", additions: 1, deletions: 0 }),
      ],
    }],
    directories: [],
  }
  const view = panel()
  expect(view.find('[aria-label="Changed files"]').exists()).toBe(false)
  expect(view.findAll("[data-git-cards] article")).toHaveLength(4)
  const toggle = view.get('button[aria-label="Show file tree"]')
  await toggle.trigger("click")
  expect(view.find('button[aria-label="Hide file tree"]').exists()).toBe(true)
  expect(view.findAll("[data-git-cards] article")).toHaveLength(4)
  const tree = view.get('[aria-label="Changed files"]')
  const cards = view.get("[data-git-cards]")
  const unstaged = tree.get('[data-kind="unstaged"]')
  expect(unstaged.get('[data-git-directory="src"]').attributes("aria-expanded")).toBe("true")
  expect(unstaged.find('[data-git-directory="src/lib"]').exists()).toBe(true)
  const nested = unstaged.get('button[data-git-path="src/lib/util.ts"][data-git-kind="unstaged"]')
  expect(nested.text()).toContain("util.ts")
  expect(nested.text()).not.toContain("src/lib")
  const nestedCard = cards.get('article[data-git-path="src/lib/util.ts"][data-git-kind="unstaged"]')
  const scroll = vi.spyOn(nestedCard.element, "scrollIntoView").mockImplementation(() => {})
  await nested.trigger("click")
  expect(state.expand).toHaveBeenCalledWith("repo", expect.objectContaining({ path: "src/lib/util.ts", kind: "unstaged" }))
  expect(nestedCard.get("button").attributes("aria-expanded")).toBe("true")
  expect(scroll).toHaveBeenCalledWith({ block: "start" })
  expect(view.find("[role=dialog]").exists()).toBe(false)
  await tree.get('[data-kind="staged"]').get('button[aria-label="View Staged diff for src/app.ts"]').trigger("click")
  expect(state.expand).toHaveBeenLastCalledWith("repo", expect.objectContaining({ path: "src/app.ts", kind: "staged" }))
  expect(cards.get('[data-kind="staged"] button').attributes("aria-expanded")).toBe("true")
  expect(nestedCard.get("button").attributes("aria-expanded")).toBe("true")
  await unstaged.get('[data-git-directory="src"]').trigger("click")
  expect(unstaged.get('[data-git-directory="src"]').attributes("aria-expanded")).toBe("false")
  expect(unstaged.find('[data-git-path="src/lib/util.ts"]').exists()).toBe(false)
  expect(unstaged.find('[data-git-directory="src/lib"]').exists()).toBe(false)
  expect(tree.find('[data-git-path="new.txt"]').exists()).toBe(true)
  await view.get('button[aria-label="Hide file tree"]').trigger("click")
  expect(view.find('[aria-label="Changed files"]').exists()).toBe(false)
  expect(view.findAll("[data-git-cards] article")).toHaveLength(4)
  await cards.get('article[data-git-path="src/lib/util.ts"] button').trigger("click")
  expect(state.collapse).toHaveBeenCalledWith("repo", "src/lib/util.ts", "unstaged")
  expect(cards.get('article[data-git-path="src/lib/util.ts"] button').attributes("aria-expanded")).toBe("false")
  expect(cards.get('[data-kind="staged"] button').attributes("aria-expanded")).toBe("true")
})

test("bounds the initial mount of a large review and keeps totals, search and the active editor available", async () => {
  const changes = Array.from({ length: 300 }, (_, i) => change({ path: `src/file${i}.ts` }))
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abc", changes }],
    directories: [],
  }
  const pinia = createPinia()
  const comments = useInlineCommentsStore(pinia)
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  await view.get("[data-git-tree-toggle]").trigger("click")
  const cards = view.get("[data-git-cards]")
  const tree = view.get("[data-git-tree]")
  expect(view.get("[data-git-files-count]").text()).toBe("300 changed files")
  expect(tree.get("[data-git-group-count]").text()).toBe("300")
  const mounted = cards.findAll("article").length
  expect(mounted).toBeGreaterThan(0)
  expect(mounted).toBeLessThan(30)
  expect(tree.findAll("button[data-git-path]").length).toBeLessThan(30)
  const last = 'article[data-git-path="src/file299.ts"]'
  expect(cards.find(last).exists()).toBe(false)
  await tree.get('input[aria-label="Filter files"]').setValue("file299")
  expect(tree.get('button[data-git-path="src/file299.ts"]').text()).toContain("file299.ts")

  // An editor outside the current range must not pull in every intervening file.
  comments.createThread({ ...reviewThread("src/file299.ts", "unstaged", "L2"), sessionId: "11" })
  await nextTick()
  expect(cards.find(last).exists()).toBe(true)
  expect(cards.findAll("article")).toHaveLength(mounted + 1)
  comments.activeThreadId = null
  await nextTick()
  expect(cards.find(last).exists()).toBe(false)
})

test("opens the file tree by default on wide panels with a resizable splitter and search filtering", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{
      id: "repo",
      root: "/code/repo",
      branch: "main",
      head: "abcdef123456",
      changes: [change({ path: "apps/daemon/src/main.ts" }), change({ path: "apps/daemon/src/util.ts" })],
    }],
    directories: [],
  }
  const resizes: ResizeObserverCallback[] = []
  const original = globalThis.ResizeObserver
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resizes.push(callback) }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  })
  try {
    const view = panel()
    await nextTick()
    await flushPromises()
    expect(resizes.length).toBeGreaterThan(0)
    for (const callback of resizes) callback([{ contentRect: { width: 900, height: 500 } } as ResizeObserverEntry], {} as ResizeObserver)
    await nextTick()
    expect(view.find("[data-git-split]").exists()).toBe(true)
    expect(view.find('[role="separator"][aria-label="Resize file tree"]').exists()).toBe(true)
    const tree = view.get('[aria-label="Changed files"]')
    expect(tree.get('[data-git-directory="apps/daemon/src"]').text()).toBe("apps/daemon/src")
    const input = tree.get('input[aria-label="Filter files"]')
    await input.setValue("util")
    expect(tree.find('[data-git-path="apps/daemon/src/util.ts"]').exists()).toBe(true)
    expect(tree.find('[data-git-path="apps/daemon/src/main.ts"]').exists()).toBe(false)
    expect(view.findAll("[data-git-cards] article")).toHaveLength(2)
    await view.get('button[aria-label="Hide file tree"]').trigger("click")
    expect(view.find("[data-git-split]").exists()).toBe(false)
    expect(view.findAll("[data-git-cards] article")).toHaveLength(2)
  } finally {
    vi.stubGlobal("ResizeObserver", original)
  }
})

test("shows comment counts from foundation threads in the file tree and ignores resolved ones", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const pinia = createPinia()
  const comments = useInlineCommentsStore(pinia)
  comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L2"), sessionId: "11", body: "Rename this constant" })
  const resolved = comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L4"), sessionId: "11", body: "Resolved note" })
  comments.resolveThread("11", resolved.id)
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  await view.get('button[aria-label="Show file tree"]').trigger("click")
  expect(view.get('[aria-label="Changed files"] [data-git-comment-count]').text()).toBe("1")
})

function stubCardIntersections() {
  const observers: { callback: IntersectionObserverCallback; rootMargin?: string }[] = []
  const original = globalThis.IntersectionObserver
  vi.stubGlobal("IntersectionObserver", class {
    constructor(observerCallback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      observers.push({ callback: observerCallback, rootMargin: options?.rootMargin })
    }
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
    takeRecords(): IntersectionObserverEntry[] { return [] }
  })
  const entry = (target: Element, isIntersecting = true, top = 0) => ({ target, isIntersecting, boundingClientRect: { top } }) as unknown as IntersectionObserverEntry
  return { observers, original, entry }
}

test("scroll spy highlights only the file currently in view instead of every expanded card", async () => {
  const { observers, original, entry } = stubCardIntersections()
  try {
    state.snapshot.value = {
      sessionId: "11",
      repositories: [{
        id: "repo",
        root: "/code/repo",
        branch: "main",
        head: "abcdef123456",
        changes: [change({ path: "src/a.ts" }), change({ path: "src/b.ts" })],
      }],
      directories: [],
    }
    const view = panel()
    await view.get('button[aria-label="Show file tree"]').trigger("click")
    const cards = view.get("[data-git-cards]")
    expect(cards.findAll("article[data-git-diff]")).toHaveLength(2)
    await flushPromises()
    await nextTick()
    const tree = view.get('[aria-label="Changed files"]')
    expect(tree.findAll('[aria-current="true"]')).toHaveLength(0)
    expect(observers).toHaveLength(1)
    const callback = observers.findLast(observer => observer.rootMargin === "0px")?.callback
    expect(callback).toBeTypeOf("function")
    const first = cards.get('article[data-git-path="src/a.ts"]').element
    const second = cards.get('article[data-git-path="src/b.ts"]').element
    callback!([entry(first, true, 50), entry(second, true, 300)], {} as IntersectionObserver)
    await nextTick()
    expect(tree.findAll('[aria-current="true"]').map(row => row.attributes("data-git-path"))).toEqual(["src/a.ts"])
    callback!([entry(first, false, 50), entry(second, true, 10)], {} as IntersectionObserver)
    await nextTick()
    expect(tree.findAll('[aria-current="true"]').map(row => row.attributes("data-git-path"))).toEqual(["src/b.ts"])
  } finally {
    vi.stubGlobal("IntersectionObserver", original)
  }
})

test("defaults to base branch mode without live-updating copy and toggles to uncommitted changes", async () => {
  const branchChange = change({ kind: "branch", additions: 5, deletions: 2 })
  state.snapshot.value = { sessionId: "11", repositories: [{ id: "repo", root: "/code/repo", branch: "feat/demo", head: "abcdef123456", baseBranch: "origin/main", changes: [branchChange] }], directories: [] }
  const view = panel()
  expect(toValue(activeMode)).toBe("base")
  expect(view.text()).not.toContain("Updating live")
  expect(view.text()).toContain("vs origin/main")
  expect(view.get('[data-git-mode="base"]').attributes("aria-pressed")).toBe("true")
  expect(view.get('[data-git-mode="uncommitted"]').attributes("aria-pressed")).toBe("false")
  expect(view.get('[data-kind="branch"] button').attributes("aria-expanded")).toBe("true")
  await view.get('[data-kind="branch"] button[aria-label="Hide diff for src/app.ts"]').trigger("click")
  expect(state.collapse).toHaveBeenLastCalledWith("repo", "src/app.ts", "branch")
  expect(view.get('[data-kind="branch"] button').attributes("aria-expanded")).toBe("false")
  await view.get('[data-git-mode="uncommitted"]').trigger("click")
  expect(toValue(activeMode)).toBe("uncommitted")
  expect(view.get('[data-git-mode="uncommitted"]').attributes("aria-pressed")).toBe("true")
  expect(view.get('[data-kind="branch"] button').attributes("aria-expanded")).toBe("true")
})

test("continues auto-expansion when a pending row remounts with its diff already ready", async () => {
  const { observers, original, entry } = stubCardIntersections()
  try {
    const first = change()
    const next = change({ path: "src/next.ts" })
    const preceding = Array.from({ length: 40 }, (_, i) => change({ path: `a${i}.ts` }))
    const snapshot = (changes: GitFileChange[]): GitStatusSnapshot => ({
      sessionId: "11",
      repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abc", changes }],
      directories: [],
    })
    const originalOrder = snapshot([first, next, ...preceding])
    state.snapshot.value = originalOrder
    const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [createPinia(), i18n] } })
    wrappers.push(view)
    const intersect = () => {
      const auto = observers.findLast(observer => observer.rootMargin === "0px")!
      const rows = [first, next].map(file => view.get(`article[data-git-path="${file.path}"]`))
      auto.callback(rows.map(row => entry(row.element)), {} as IntersectionObserver)
    }
    await nextTick()
    intersect()
    await nextTick()
    expect(state.expand).toHaveBeenCalledExactlyOnceWith("repo", first)

    // A status update pushes the opening row out of the virtual window.
    state.snapshot.value = snapshot([...preceding, first, next])
    await nextTick()
    expect(view.find('article[data-git-path="src/app.ts"]').exists()).toBe(false)
    storeCard(fileDiff({ patch: "" }))
    state.snapshot.value = originalOrder
    await nextTick()
    expect(view.get('article[data-git-path="src/app.ts"]').attributes("data-git-diff")).toBe("unstaged")
    intersect()
    expect(state.expand).toHaveBeenCalledTimes(2)
    expect(state.expand).toHaveBeenLastCalledWith("repo", next)
  } finally {
    vi.stubGlobal("IntersectionObserver", original)
  }
})

test("auto-expands one small file per layout and keeps large, generated, and deleted files behind Load diff", async () => {
  const { observers, original, entry } = stubCardIntersections()
  try {
    state.snapshot.value = {
      sessionId: "11",
      repositories: [{
        id: "repo",
        root: "/code/repo",
        branch: "main",
        head: "abcdef123456",
        changes: [
          change({ path: "src/small.ts", additions: 4, deletions: 2 }),
          change({ path: "src/large.ts", additions: 401, deletions: 0 }),
          change({ path: "pnpm-lock.yaml", additions: 3, deletions: 0 }),
          change({ path: "src/removed.ts", status: "deleted", additions: 0, deletions: 10 }),
          change({ path: "src/next.ts" }),
        ],
      }],
      directories: [],
    }
    const view = panel()
    await flushPromises()
    await nextTick()
    const auto = observers.findLast(observer => observer.rootMargin === "0px")?.callback
    expect(auto).toBeTypeOf("function")
    const cards = view.get("[data-git-cards]")
    const small = cards.get('article[data-git-path="src/small.ts"]')
    const large = cards.get('article[data-git-path="src/large.ts"]')
    const lock = cards.get('article[data-git-path="pnpm-lock.yaml"]')
    const deleted = cards.get('article[data-git-path="src/removed.ts"]')
    const next = cards.get('article[data-git-path="src/next.ts"]')
    auto!([small, large, lock, deleted, next].map(article => entry(article.element)), {} as IntersectionObserver)
    await flushPromises()
    expect(state.expand).toHaveBeenCalledTimes(1)
    expect(state.expand).toHaveBeenCalledWith("repo", expect.objectContaining({ path: "src/small.ts" }))
    expect(small.attributes("data-git-diff")).toBe("unstaged")
    expect(large.attributes("data-git-diff")).toBeUndefined()
    expect(large.get("[data-git-diff-prompt]").text()).toContain("Large diff hidden")
    expect(lock.get("[data-git-diff-prompt]").text()).toContain("lockfile diff hidden")
    expect(deleted.get("[data-git-diff-prompt]").text()).toContain("Deleted file diff hidden")
    storeCard(fileDiff({ path: "src/small.ts", patch: "" }))
    await flushPromises()
    const afterLayout = observers.at(-1)!.callback
    afterLayout([{ ...entry(next.element), isIntersecting: false }], {} as IntersectionObserver)
    expect(state.expand).toHaveBeenCalledTimes(1)
    afterLayout([entry(next.element)], {} as IntersectionObserver)
    expect(state.expand).toHaveBeenLastCalledWith("repo", expect.objectContaining({ path: "src/next.ts" }))
    storeCard(fileDiff({ path: "src/next.ts", oldContent: "line\n".repeat(41_000) }))
    await flushPromises()
    expect(next.attributes("data-git-diff")).toBeUndefined()
    expect(next.get("[data-git-diff-prompt]").text()).toContain("Large diff hidden")
    state.cards.value = new Map()
    await next.get("[data-git-load-diff]").trigger("click")
    expect(next.attributes("data-git-diff")).toBe("unstaged")
    await large.get("[data-git-load-diff]").trigger("click")
    await flushPromises()
    expect(state.expand).toHaveBeenLastCalledWith("repo", expect.objectContaining({ path: "src/large.ts" }))
    expect(large.attributes("data-git-diff")).toBe("unstaged")
  } finally {
    vi.stubGlobal("IntersectionObserver", original)
  }
})

test("card header opens Preview, auto-collapses when viewed, and resets Viewed after the file changes", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ additions: 2, deletions: 1 })] }],
    directories: [],
  }
  const view = panel()
  const cards = view.get("[data-git-cards]")
  const article = cards.get('article[data-git-path="src/app.ts"]')
  expect(article.attributes("data-git-diff")).toBe("unstaged")
  await article.get('[data-git-action="view-file"]').trigger("click")
  expect(openResourceFromAction).toHaveBeenCalledWith({
    request: { target: { kind: "local" }, sessionId: "11", uri: "/code/repo/src/app.ts" },
    title: "app.ts",
    source: { sessionId: "11" },
  })
  await article.get("[data-git-viewed-checkbox]").trigger("click")
  await flushPromises()
  expect(state.collapse).toHaveBeenCalledWith("repo", "src/app.ts", "unstaged")
  expect(article.attributes("data-git-diff")).toBeUndefined()
  expect(article.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("true")
  expect(view.get("[data-git-viewed-progress]").text()).toContain("1 / 1 viewed")

  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ additions: 5, deletions: 1 })] }],
    directories: [],
  }
  await nextTick()
  await flushPromises()
  expect(article.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("false")
  expect(view.get("[data-git-viewed-progress]").text()).toContain("0 / 1 viewed")
})

test("toolbar expands and collapses all visible cards and hides viewed files", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{
      id: "repo",
      root: "/code/repo",
      branch: "main",
      head: "abcdef123456",
      changes: [change({ path: "src/app.ts" }), change({ path: "src/other.ts", additions: 1, deletions: 1 })],
    }],
    directories: [],
  }
  const view = panel()
  const toolbar = view.findComponent(GitChangesToolbar)
  expect(view.get("[data-git-files-count]").text()).toBe("2 changed files")
  expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(2)
  await view.get("[data-git-collapse-all]").trigger("click")
  await flushPromises()
  expect(state.collapse).toHaveBeenCalledTimes(2)
  expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(0)
  await view.get("[data-git-expand-all]").trigger("click")
  await flushPromises()
  expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(2)

  const appCard = view.get('[data-git-cards] article[data-git-path="src/app.ts"]')
  await appCard.get("[data-git-viewed-checkbox]").trigger("click")
  await flushPromises()
  toolbar.vm.$emit("update:hideViewed", true)
  await flushPromises()
  expect(view.findAll("[data-git-cards] article")).toHaveLength(1)
  expect(view.find('[data-git-cards] article[data-git-path="src/app.ts"]').exists()).toBe(false)
  expect(view.find('[data-git-cards] article[data-git-path="src/other.ts"]').exists()).toBe(true)
})


test("does not auto-expand viewed files or cards while disconnected", async () => {
  const { observers, original, entry } = stubCardIntersections()
  try {
    state.snapshot.value = {
      sessionId: "11",
      repositories: [{
        id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456",
        changes: [change({ path: "src/viewed.ts" }), change({ path: "src/visible.ts" })],
      }],
      directories: [],
    }
    const view = panel()
    await flushPromises()
    await nextTick()
    const auto = observers.findLast(observer => observer.rootMargin === "0px")?.callback
    expect(auto).toBeTypeOf("function")
    const cards = view.get("[data-git-cards]")
    const viewedCard = cards.get('article[data-git-path="src/viewed.ts"]')
    const visibleCard = cards.get('article[data-git-path="src/visible.ts"]')
    await viewedCard.get("[data-git-viewed-checkbox]").trigger("click")
    await flushPromises()
    auto!([viewedCard, visibleCard].map(article => entry(article.element)), {} as IntersectionObserver)
    await flushPromises()
    expect(state.expand).toHaveBeenCalledTimes(1)
    expect(state.expand).toHaveBeenCalledWith("repo", expect.objectContaining({ path: "src/visible.ts" }))

    state.expand.mockClear()
    connected.value = false
    state.snapshot.value = {
      sessionId: "11",
      repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ path: "src/offline.ts" })] }],
      directories: [],
    }
    const offline = panel()
    await flushPromises()
    await nextTick()
    const offlineAuto = observers.at(-1)?.callback
    const offlineCard = offline.get('[data-git-cards] article[data-git-path="src/offline.ts"]')
    offlineAuto!([entry(offlineCard.element)], {} as IntersectionObserver)
    await flushPromises()
    expect(state.expand).not.toHaveBeenCalled()
  } finally {
    vi.stubGlobal("IntersectionObserver", original)
  }
})

test("unhides and scrolls to a viewed file when locating its comment", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ path: "src/app.ts" })] }],
    directories: [],
  }
  const pinia = createPinia()
  const comments = useInlineCommentsStore(pinia)
  const thread = comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L2"), sessionId: "11", body: "Rename this constant" })
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  const toolbar = view.findComponent(GitChangesToolbar)
  await view.get('[data-git-cards] article[data-git-path="src/app.ts"] [data-git-viewed-checkbox]').trigger("click")
  await flushPromises()
  toolbar.vm.$emit("update:hideViewed", true)
  await flushPromises()
  expect(view.find("[data-git-cards] article").exists()).toBe(false)
  const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  comments.locateThread("11", thread.id)
  await flushPromises()
  await nextTick()
  expect(toolbar.props("hideViewed")).toBe(false)
  expect(view.find('[data-git-cards] article[data-git-path="src/app.ts"]').exists()).toBe(true)
  expect(state.expand).toHaveBeenCalledWith("repo", expect.objectContaining({ path: "src/app.ts" }))
  expect(scroll).toHaveBeenCalledWith({ block: "start" })
  scroll.mockRestore()
})

test("locating a comment from an absent repository leaves a sibling's identical file hidden", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "sibling", root: "/code/sibling", branch: "main", head: null, changes: [change({ path: "src/app.ts" })] }],
    directories: [],
  }
  const pinia = createPinia()
  const comments = useInlineCommentsStore(pinia)
  const thread = comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L2"), sessionId: "11", body: "Only in repo" })
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  await view.get("[data-git-viewed-checkbox]").trigger("click")
  const toolbar = view.findComponent(GitChangesToolbar)
  toolbar.vm.$emit("update:hideViewed", true)
  await flushPromises()
  comments.locateThread("11", thread.id)
  await flushPromises()
  expect(toolbar.props("hideViewed")).toBe(true)
  expect(view.find("[data-git-cards] article").exists()).toBe(false)
})

test("distinguishes an all-viewed hidden repository from a clean repository", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const view = panel()
  await view.get('[data-git-cards] article[data-git-path="src/app.ts"] [data-git-viewed-checkbox]').trigger("click")
  const toolbar = view.findComponent(GitChangesToolbar)
  toolbar.vm.$emit("update:hideViewed", true)
  await flushPromises()
  expect(view.get("[data-git-cards]").text()).toContain("All changes viewed and hidden")
  expect(view.get("[data-git-cards]").text()).not.toContain("No changes")
  await view.get('button[aria-label="Show file tree"]').trigger("click")
  await flushPromises()
  expect(view.get('[aria-label="Changed files"]').text()).toContain("All changes viewed and hidden")
  expect(view.get('[aria-label="Changed files"]').text()).not.toContain("No changes")
})

test("disables View file for deleted files", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change({ path: "src/removed.ts", status: "deleted", additions: 0, deletions: 4 })] }],
    directories: [],
  }
  const view = panel()
  const button = view.get('[data-git-cards] article [data-git-action="view-file"]')
  expect(button.attributes("aria-disabled")).toBe("true")
  await button.trigger("click")
  expect(openResourceFromAction).not.toHaveBeenCalled()
})

test("requests diff context and updates whitespace hiding from the settings menu", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const view = panel()
  await flushPromises()
  expect(toValue(activeOptions?.includeContext)).toBe(true)
  expect(toValue(activeOptions?.ignoreWhitespace)).toBe(false)
  const toolbar = view.findComponent(GitChangesToolbar)
  toolbar.vm.$emit("update:ignoreWhitespace", true)
  await nextTick()
  expect(toolbar.props("ignoreWhitespace")).toBe(true)
  expect(toValue(activeOptions?.ignoreWhitespace)).toBe(true)
})


function reviewThread(path: string, kind: "staged" | "unstaged", range: string) {
  return {
    label: `${path} · ${range}`,
    uri: `deskfleet://git-diff/repo/${encodeURIComponent(`${path} · ${range}`)}`,
    quote: `@@ ${path} (${kind}, ${range}) @@\n-old\n+new`,
    anchor: {
      kind: "lines" as const,
      targetKey: `git-diff:repo:${kind}:${path}`,
      origin: { kind: "git-diff" as const, repositoryId: "repo", path, changeKind: kind },
      startIndex: 1,
      endIndex: 1,
    },
  }
}

test("toolbar sends pending git-diff threads through the foundation and marks them submitted", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const pinia = createPinia()
  const agents = useAgentSessionsStore(pinia)
  const comments = useInlineCommentsStore(pinia)
  const first = comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L2"), sessionId: "11", body: "Rename this constant" })
  const second = comments.createThread({ ...reviewThread("src/other.ts", "staged", "L10-L12"), sessionId: "11", body: "Add a test\nand update docs" })
  const unrelated = comments.createThread({
    sessionId: "11",
    label: "plan.md · L3",
    uri: "deskfleet://comment/blocks/plan",
    quote: "@@ plan.md (L3) @@\nShip it.",
    body: "Preview note",
    anchor: { kind: "blocks", targetKey: "preview:plan.md:markdown", startIndex: 1, endIndex: 1, startLine: 3, endLine: 3 },
  })
  agents.drafts["11"] = "unsent draft"
  agents.draftAttachments["11"] = [{ id: "keep", kind: "pasted_text", text: "keep me", lines: 1 }]
  const submit = vi.spyOn(agents, "submit").mockResolvedValue(undefined as never)
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  await flushPromises()

  const send = view.get("[data-git-submit-review]")
  expect(send.text()).toContain("Send review (2)")
  await send.trigger("click")
  await flushPromises()
  expect(submit).toHaveBeenCalledTimes(1)
  expect(submit).toHaveBeenCalledWith("11", commentThreadsToBlocks([first, second]), "backlog", undefined, null)
  expect(comments.findThread("11", first.id)?.status).toBe("submitted")
  expect(comments.findThread("11", second.id)?.status).toBe("submitted")
  expect(comments.pendingThreads("11").map(thread => thread.id)).toEqual([unrelated.id])
  expect(agents.drafts["11"]).toBe("unsent draft")
  expect(agents.draftAttachments["11"]).toEqual([{ id: "keep", kind: "pasted_text", text: "keep me", lines: 1 }])
  expect(view.get("[data-git-submit-review]").text()).toContain("Send review (0)")
  expect(view.get("[data-git-submit-review]").attributes("aria-disabled")).toBe("true")
})

test("review submission failure shows an error and keeps pending threads", async () => {
  state.snapshot.value = {
    sessionId: "11",
    repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: [change()] }],
    directories: [],
  }
  const pinia = createPinia()
  const agents = useAgentSessionsStore(pinia)
  const comments = useInlineCommentsStore(pinia)
  const thread = comments.createThread({ ...reviewThread("src/app.ts", "unstaged", "L2"), sessionId: "11", body: "Rename this constant" })
  vi.spyOn(agents, "submit").mockRejectedValueOnce(new Error("Relay offline"))
  const view = mount(GitChanges, { props: { sessionId: "11", enabled: true }, global: { ...global, plugins: [pinia, i18n] } })
  wrappers.push(view)
  await flushPromises()

  await view.get("[data-git-submit-review]").trigger("click")
  await flushPromises()
  expect(view.get("[data-git-review-error]").text()).toBe("Could not send review comments: Relay offline")
  expect(comments.findThread("11", thread.id)?.status).toBe("draft")
  expect(comments.pendingThreads("11").map(item => item.id)).toEqual([thread.id])
  const send = view.get("[data-git-submit-review]")
  expect(send.attributes("aria-disabled")).toBeUndefined()
  expect(send.attributes("aria-busy")).toBeUndefined()
})

test("collapse all marks every card collapsed so scrolling to unloaded cards does not load diffs", async () => {
  const { observers, original, entry } = stubCardIntersections()
  try {
    const files = Array.from({ length: 6 }, (_, index) => change({ path: `src/file${index}.ts` }))
    state.snapshot.value = {
      sessionId: "11",
      repositories: [{ id: "repo", root: "/code/repo", branch: "main", head: "abcdef123456", changes: files }],
      directories: [],
    }
    const view = panel()
    await view.get('button[aria-label="Show file tree"]').trigger("click")
    await flushPromises()
    await nextTick()
    const intersect = (paths: string[]) => {
      const callback = observers.findLast(observer => observer.rootMargin === "0px")!.callback
      callback(
        paths.map((path, index) => entry(view.get(`[data-git-cards] article[data-git-path="${path}"]`).element, true, index * 40)),
        {} as IntersectionObserver,
      )
    }

    // Small files start expanded, while lazy loading fetches only the top visible card first.
    expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(6)
    intersect(["src/file0.ts", "src/file1.ts"])
    await flushPromises()
    expect(state.expand).toHaveBeenCalledTimes(1)
    expect(state.expand).toHaveBeenCalledWith("repo", expect.objectContaining({ path: "src/file0.ts" }))

    // Collapse all marks every card collapsed, including cards whose diffs were never loaded.
    await view.get("[data-git-collapse-all]").trigger("click")
    await flushPromises()
    expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(0)
    state.expand.mockClear()

    // Scrolling through previously unloaded cards updates scroll spy without loading or expanding diffs.
    const callback = observers.findLast(observer => observer.rootMargin === "0px")!.callback
    callback([
      entry(view.get('[data-git-cards] article[data-git-path="src/file0.ts"]').element, false, -200),
      entry(view.get('[data-git-cards] article[data-git-path="src/file1.ts"]').element, false, -160),
      entry(view.get('[data-git-cards] article[data-git-path="src/file3.ts"]').element, true, 10),
      entry(view.get('[data-git-cards] article[data-git-path="src/file4.ts"]').element, true, 50),
    ], {} as IntersectionObserver)
    await flushPromises()
    expect(state.expand).not.toHaveBeenCalled()
    expect(view.findAll("[data-git-cards] article[data-git-diff]")).toHaveLength(0)
    expect(view.get('[aria-label="Changed files"] [aria-current="true"]').attributes("data-git-path")).toBe("src/file3.ts")

    // Manually expanding a single card loads only that card while neighboring collapsed cards stay unloaded.
    await view.get('[data-git-cards] article[data-git-path="src/file4.ts"] button[data-git-path="src/file4.ts"]').trigger("click")
    storeCard(fileDiff({ path: "src/file4.ts" }))
    await flushPromises()
    intersect(["src/file4.ts", "src/file5.ts"])
    await flushPromises()
    expect(state.expand).toHaveBeenCalledExactlyOnceWith("repo", expect.objectContaining({ path: "src/file4.ts" }))
    expect(view.findAll("[data-git-cards] article[data-git-diff]").map(card => card.attributes("data-git-path"))).toEqual(["src/file4.ts"])
  } finally {
    vi.stubGlobal("IntersectionObserver", original)
  }
})
