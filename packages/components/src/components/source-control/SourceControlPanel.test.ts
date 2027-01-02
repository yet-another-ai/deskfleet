import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { reactive, ref } from "vue"
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from "vitest"
import type {
  GitAbortRequest,
  GitCheckout,
  GitCommitDetail,
  GitCommitFileDiff,
  GitCommitRequest,
  GitCommitResult,
  GitDiffRequest,
  GitDiscardRequest,
  GitFileDiff,
  GitLogResult,
  GitOperationState,
  GitPullRequest,
  GitPushRequest,
  GitStageRequest,
  GitStatusSnapshot,
} from "@deskfleet/protocol/git"
import { quintTraces } from "../../../../../scripts/quint-traces.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { deferred } from "../../test/desktop-media.ts"
import { buildGitDiffBundle, type GitDiffBundle, type GitDiffSource } from "../details/git-diff-bundle.ts"
import CommitGraphView from "./CommitGraphView.vue"
import SourceControlPanel from "./SourceControlPanel.vue"

const context = ref({
  session: { id: "30", archiveState: "active" },
  machine: { id: "m1", online: true },
  workspace: { id: "ws-1", name: "Demo", trusted: false, directories: [{ path: "/repo" }] },
})
const stop = vi.fn()
const statusSnapshot = ref<GitStatusSnapshot>({
  sessionId: "30",
  workspaceTrusted: false,
  directories: [{ path: "/repo", repositoryId: "repo-1" }],
  repositories: [{
    id: "repo-1",
    root: "/repo",
    branch: "main",
    head: "1111111111111111111111111111111111111111",
    upstream: "origin/main",
    ahead: 1,
    behind: 0,
    operationState: null,
    changes: [
      { path: "staged.ts", kind: "staged", status: "modified", additions: 3, deletions: 1 },
      { path: "unstaged.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 0 },
      { path: "new.ts", kind: "untracked", status: "untracked", additions: 5, deletions: 0 },
    ],
  }],
})
const logResult = ref<GitLogResult>({
  repositoryId: "repo-1",
  scope: "head",
  head: "1111111111111111111111111111111111111111",
  commits: [{
    oid: "1111111111111111111111111111111111111111",
    parents: [],
    authorName: "Alice",
    authorEmail: "alice@example.invalid",
    authoredAt: Math.floor(Date.now() / 1000) - 60,
    subject: "initial commit",
    refs: [{ kind: "head", name: "HEAD" }, { kind: "local", name: "main" }],
  }],
  hasMore: false,
})
const detailResult: GitCommitDetail = {
  repositoryId: "repo-1",
  oid: "1111111111111111111111111111111111111111",
  parents: [],
  authorName: "Alice",
  authorEmail: "alice@example.invalid",
  authoredAt: Math.floor(Date.now() / 1000) - 60,
  subject: "initial commit",
  body: "Detailed body",
  files: [{ path: "staged.ts", status: "added", additions: 3, deletions: 0 }],
}
const fileDiffResult: GitCommitFileDiff = {
  repositoryId: "repo-1",
  oid: "1111111111111111111111111111111111111111",
  path: "staged.ts",
  patch: "diff --git a/staged.ts b/staged.ts\n--- /dev/null\n+++ b/staged.ts\n@@ -0,0 +1 @@\n+export const x = 1\n",
  binary: false,
  truncated: false,
}

const service = reactive({
  state: "connected",
  sessions: { "30": agentSnapshot().session } as Record<string, ReturnType<typeof agentSnapshot>["session"]>,
  isWorking: vi.fn(() => false),
  gitStatus: vi.fn(async () => statusSnapshot.value),
  gitDiff: vi.fn(async (_req?: GitDiffRequest): Promise<GitFileDiff> => ({ sessionId: "30", repositoryId: "repo-1", path: "staged.ts", kind: "staged", patch: "", binary: false, truncated: false })),
  gitStage: vi.fn(async () => null),
  gitUnstage: vi.fn(async () => null),
  gitCommit: vi.fn(async (): Promise<GitCommitResult> => ({ oid: "2".repeat(40), summary: "feat: test" })),
  gitPush: vi.fn(async () => ({ remote: "origin", branch: "main" })),
  gitFetch: vi.fn(async () => ({ remote: "origin" })),
  gitPull: vi.fn(async () => ({ remote: "origin", branch: "main", head: "3333333333333333333333333333333333333333" })),
  gitDiscard: vi.fn(async () => null),
  gitAbort: vi.fn(async () => ({ operation: "merge" as const })),
  gitLog: vi.fn(async () => logResult.value),
  gitCommitDetail: vi.fn(async () => detailResult),
  gitCommitDiff: vi.fn(async () => fileDiffResult),
  watchGit: vi.fn(async () => stop),
})

const fleet = reactive({
  findWorkspace: vi.fn(() => ({ machine: context.value.machine, workspace: context.value.workspace })),
  updateWorkspace: vi.fn(async (_id: string, _name: string, _dirs: { path: string }[], trusted?: boolean) => {
    if (trusted !== undefined) {
      context.value.workspace.trusted = trusted
      statusSnapshot.value = { ...statusSnapshot.value, workspaceTrusted: trusted }
    }
  }),
})

vi.mock("../../composables/useRouteWorktree.ts", () => ({ useRouteWorktree: () => context }))
vi.mock("../../stores/agent-sessions.ts", () => ({ useAgentSessionsStore: () => service }))
vi.mock("../../stores/fleet.ts", () => ({ useFleetStore: () => fleet }))

let unmount: (() => void) | undefined
let pinia: ReturnType<typeof createPinia> | undefined
const initialStatus = statusSnapshot.value

const defaultWorkspace = { id: "ws-1", name: "Demo", trusted: false, directories: [{ path: "/repo" }] }

beforeEach(() => {
  window.localStorage.clear()
  pinia = createPinia()
  context.value.session.id = "30"
  context.value.workspace = { ...defaultWorkspace }
  statusSnapshot.value = initialStatus
  logResult.value = {
    repositoryId: "repo-1",
    scope: "head",
    head: "1111111111111111111111111111111111111111",
    commits: [{
      oid: "1111111111111111111111111111111111111111",
      parents: [],
      authorName: "Alice",
      authorEmail: "alice@example.invalid",
      authoredAt: Math.floor(Date.now() / 1000) - 60,
      subject: "initial commit",
      refs: [{ kind: "head", name: "HEAD" }, { kind: "local", name: "main" }],
    }],
    hasMore: false,
  }
  service.sessions["30"] = agentSnapshot().session
  vi.clearAllMocks()
})

afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  unmount?.()
  unmount = undefined
  if (pinia) disposePinia(pinia)
  pinia = undefined
  await router.replace("/")
})

test.each(["stage", "commit", "return", "trust", "log"])("pins commit and push through a delayed %s", async phase => {
  const gate = deferred<void>()
  const first = initialStatus.repositories[0]!
  const staged = phase === "stage" ? [] : first.changes.filter(change => change.kind === "staged")
  statusSnapshot.value = {
    ...initialStatus, workspaceTrusted: phase !== "trust",
    repositories: [
      { ...first, changes: [...staged, first.changes[1]!] },
      { ...first, id: "repo-2", root: "/b" },
    ],
  }
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()
  if (phase === "stage") service.gitStage.mockImplementationOnce(async () => { await gate.promise; return null })
  else if (phase === "trust") fleet.updateWorkspace.mockImplementationOnce(() => gate.promise)
  else if (phase === "log") service.gitLog.mockImplementationOnce(async () => { await gate.promise; return logResult.value })
  else service.gitCommit.mockImplementationOnce(async () => { await gate.promise; return { oid: "2".repeat(40), summary: "hello" } })
  const input = wrapper.get("[data-sc-commit-input]")
  await input.setValue("hello")
  await input.trigger("keydown", { key: "Enter", ctrlKey: true, shiftKey: true })
  await flushPromises()
  if (phase === "trust") {
    document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-trust]")!.click()
    await flushPromises()
    expect(fleet.updateWorkspace).toHaveBeenCalledOnce()
  } else if (phase === "stage") expect(service.gitStage).toHaveBeenCalledOnce()
  else expect(service.gitCommit).toHaveBeenCalledOnce()
  if (phase === "log") {
    expect(service.gitLog).toHaveBeenCalledTimes(2)
    expect(service.gitPush).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      sessionId: "30", repositoryId: "repo-1", expectedCheckout: { branch: "main", head: "2".repeat(40) },
    }))
  }
  const select = wrapper.get("[data-sc-repo-select]")
  await select.setValue("repo-2")
  await wrapper.get("[data-sc-commit-input]").setValue("draft in B")
  if (phase === "return") await select.setValue("repo-1")
  gate.resolve()
  await flushPromises()
  if (phase === "stage" || phase === "trust") expect(service.gitCommit).not.toHaveBeenCalled()
  if (phase !== "log") expect(service.gitPush).not.toHaveBeenCalled()
  if (phase !== "return") expect(wrapper.get<HTMLTextAreaElement>("[data-sc-commit-input]").element.value).toBe("draft in B")
})

test("a hidden Source Control tab keeps the current snapshot but waits to load a different Session", async () => {
  const wrapper = mount(SourceControlPanel, { props: { active: false }, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()
  expect(service.watchGit).not.toHaveBeenCalled()
  expect(wrapper.text()).not.toContain("Git inspection is available")

  await wrapper.setProps({ active: true })
  await flushPromises()
  expect(service.watchGit).toHaveBeenCalledOnce()
  expect(wrapper.find('[data-sc-file="staged.ts"]').exists()).toBe(true)

  await wrapper.get("[data-sc-commit-input]").setValue("keep this draft")
  await wrapper.get("[data-sc-amend-checkbox]").trigger("click")
  await wrapper.get('[data-sc-file="staged.ts"] button').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview]").exists()).toBe(true)
  expect(wrapper.get("[data-sc-working-tree]").classes()).toContain("min-h-24")

  await wrapper.setProps({ active: false })
  await flushPromises()
  expect(wrapper.find('[data-sc-file="staged.ts"]').exists()).toBe(true)
  expect(wrapper.get<HTMLTextAreaElement>("[data-sc-commit-input]").element.value).toBe("keep this draft")
  expect(wrapper.get("[data-sc-amend-checkbox]").attributes("data-state")).toBe("checked")
  expect(wrapper.find("[data-sc-file-preview]").exists()).toBe(true)
  expect(wrapper.text()).not.toContain("Git inspection is available")
  expect(service.watchGit).toHaveBeenCalledOnce()

  await wrapper.setProps({ active: true })
  await flushPromises()
  expect(wrapper.get<HTMLTextAreaElement>("[data-sc-commit-input]").element.value).toBe("keep this draft")
  expect(wrapper.get("[data-sc-amend-checkbox]").attributes("data-state")).toBe("checked")

  await wrapper.setProps({ active: false })
  context.value.session.id = "31"
  service.sessions["31"] = agentSnapshot().session
  await flushPromises()
  expect(stop).toHaveBeenCalledOnce()
  expect(service.watchGit).toHaveBeenCalledOnce()
  expect(wrapper.find('[data-sc-file="staged.ts"]').exists()).toBe(false)
  await wrapper.setProps({ active: true })
  await flushPromises()
  expect(service.gitStatus).toHaveBeenLastCalledWith("31", false, "uncommitted")
})

test("stages and unstages individual files and renders the commit graph", async () => {
  const wrapper = mount(SourceControlPanel, { global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  expect(service.gitStatus).toHaveBeenCalledWith("30", false, "uncommitted")
  expect(service.gitLog).toHaveBeenCalledWith({ sessionId: "30", repositoryId: "repo-1", scope: "head", limit: 50, skip: 0 })
  expect(wrapper.find('[data-sc-file="staged.ts"]').exists()).toBe(true)
  expect(wrapper.find('[data-sc-file="unstaged.ts"]').exists()).toBe(true)
  expect(wrapper.find('[data-sc-file="new.ts"]').exists()).toBe(true)
  expect(wrapper.find('[data-sc-commit="1111111111111111111111111111111111111111"]').exists()).toBe(true)

  await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-stage-file]').trigger("click")
  await flushPromises()
  expect(service.gitStage).toHaveBeenCalledWith({ sessionId: "30", repositoryId: "repo-1", expectedCheckout: { branch: "main", head: "1".repeat(40) }, paths: ["unstaged.ts"] })

  await wrapper.get('[data-sc-file="staged.ts"] [data-sc-unstage-file]').trigger("click")
  await flushPromises()
  expect(service.gitUnstage).toHaveBeenCalledWith({ sessionId: "30", repositoryId: "repo-1", expectedCheckout: { branch: "main", head: "1".repeat(40) }, paths: ["staged.ts"] })

  await wrapper.get('[data-sc-commit="1111111111111111111111111111111111111111"] button').trigger("click")
  await flushPromises()
  expect(service.gitCommitDetail).toHaveBeenCalledWith({ sessionId: "30", repositoryId: "repo-1", oid: "1111111111111111111111111111111111111111" })
  expect(wrapper.text()).toContain("Detailed body")
})

test("commits only the staged part of a partially staged file and blocks duplicate submissions", async () => {
  const repo = initialStatus.repositories[0]!
  statusSnapshot.value = {
    ...initialStatus, workspaceTrusted: true,
    repositories: [{ ...repo, changes: [
      { path: "partial.ts", kind: "staged", status: "modified", additions: 1, deletions: 0 },
      { path: "partial.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 0 },
      { path: "new.ts", kind: "untracked", status: "untracked", additions: 3, deletions: 0 },
    ] }],
  }
  const gate = deferred<void>()
  service.gitCommit.mockImplementationOnce(async () => {
    await gate.promise
    return { oid: "2".repeat(40), summary: "partial" }
  })
  const wrapper = mount(SourceControlPanel, { global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  for (const kind of ["staged", "unstaged"]) {
    expect(wrapper.find(`[data-sc-group="${kind}"] [data-sc-file="partial.ts"]`).exists()).toBe(true)
  }
  await wrapper.get("[data-sc-commit-input]").setValue("partial")
  await wrapper.get("form").trigger("submit")
  await wrapper.get("form").trigger("submit")
  expect(service.gitStage).not.toHaveBeenCalled()
  expect(service.gitCommit).toHaveBeenCalledOnce()
  expect(wrapper.get("[data-sc-commit-submit]").attributes("aria-busy")).toBe("true")
  const push = wrapper.get<HTMLButtonElement>("[data-sc-push-button]")
  expect(push.element.disabled).toBe(true)
  expect(push.attributes("aria-busy")).toBeUndefined()
  gate.resolve()
  await flushPromises()
  expect(push.element.disabled).toBe(false)
})

test("a merge starting during workspace trust stops implicit staging on the same HEAD", async () => {
  const repo = { ...initialStatus.repositories[0]!, changes: [initialStatus.repositories[0]!.changes[1]!] }
  statusSnapshot.value = { ...initialStatus, repositories: [repo] }
  const trust = deferred<void>()
  fleet.updateWorkspace.mockImplementationOnce(() => trust.promise)
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()
  const input = wrapper.get<HTMLTextAreaElement>("[data-sc-commit-input]")
  await input.setValue("reviewed before merge")
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-trust]")!.click()
  await flushPromises()
  expect(fleet.updateWorkspace).toHaveBeenCalledOnce()

  statusSnapshot.value = { ...initialStatus, workspaceTrusted: true, repositories: [{ ...repo, operationState: "merge" }] }
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  trust.resolve()
  await flushPromises()
  expect(service.gitStage).not.toHaveBeenCalled()
  expect(service.gitCommit).not.toHaveBeenCalled()
  expect(input.element.value).toBe("reviewed before merge")
  expect(wrapper.get("[data-sc-error]").text()).toMatch(/review/i)
})

test.each([true, false])("reports a local commit without a confirmed ID (pushAfter=%s)", async pushAfter => {
  statusSnapshot.value = { ...initialStatus, workspaceTrusted: true }
  service.gitCommit.mockResolvedValueOnce({ oid: null, summary: "", output: pushAfter ? "commit output" : undefined })
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()
  const input = wrapper.get<HTMLTextAreaElement>("[data-sc-commit-input]")
  await input.setValue("saved locally")
  await input.trigger("keydown", { key: "Enter", ctrlKey: true, shiftKey: pushAfter })
  await flushPromises()
  expect(input.element.value).toBe("")
  expect(service.gitCommit).toHaveBeenCalledOnce()
  expect(service.gitPush).not.toHaveBeenCalled()
  if (pushAfter) expect(wrapper.get("[data-sc-error]").text()).toMatch(/committed locally.*not pushed/i)
  else expect(wrapper.get("[data-sc-output]").text()).toMatch(/committed locally/i)
})

test("a push that loses trust during dialog exit reopens the prompt and retries only push", async () => {
  service.gitPush.mockRejectedValueOnce(new Error("GIT_WORKSPACE_UNTRUSTED"))
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()
  const input = wrapper.get("[data-sc-commit-input]")
  await input.setValue("commit once")
  await input.trigger("keydown", { key: "Enter", ctrlKey: true, shiftKey: true })
  const confirm = () => document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-trust]")!
  // Let the entrance advance so the first close has an exit animation to reverse.
  await vi.waitFor(() => expect(Number(confirm().closest<HTMLElement>('[role="dialog"]')?.style.opacity)).toBeGreaterThan(0))
  confirm().click()
  await flushPromises()
  expect(service.gitPush).toHaveBeenCalledOnce()
  expect(confirm().closest("[inert]")).toBeNull()
  expect(confirm().disabled).toBe(false)
  confirm().click()
  await flushPromises()
  expect(fleet.updateWorkspace).toHaveBeenCalledTimes(2)
  expect(service.gitStage).not.toHaveBeenCalled()
  expect(service.gitCommit).toHaveBeenCalledOnce()
  expect(service.gitPush).toHaveBeenCalledTimes(2)
  const push = { sessionId: "30", repositoryId: "repo-1", expectedCheckout: { branch: "main", head: "2".repeat(40) } }
  expect(service.gitPush).toHaveBeenNthCalledWith(1, push)
  expect(service.gitPush).toHaveBeenNthCalledWith(2, push)
})

test("prompts for workspace trust before committing and retries commit after trusting", async () => {
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  expect(wrapper.find("[data-sc-untrusted-banner]").exists()).toBe(true)
  await wrapper.get("[data-sc-commit-input]").setValue("feat: add source control")
  await wrapper.get("form").trigger("submit")
  await flushPromises()

  expect(service.gitCommit).not.toHaveBeenCalled()
  const confirmButton = document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-trust]")
  expect(confirmButton).not.toBeNull()
  confirmButton!.click()
  await flushPromises()

  expect(fleet.updateWorkspace).toHaveBeenCalledWith("ws-1", "Demo", [{ path: "/repo" }], true)
  expect(service.gitCommit).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40), operationState: null },
    message: "feat: add source control",
  })
})

test("unstages renames with both paths, migrates open preview across stage, and forwards previousPath on commit diffs", async () => {
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      changes: [
        { path: "new-name.ts", previousPath: "old-name.ts", kind: "staged", status: "renamed", additions: 1, deletions: 1 },
        { path: "unstaged.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 0 },
      ],
    }],
  }
  service.gitCommitDetail.mockResolvedValueOnce({
    ...detailResult,
    files: [{ path: "dest.ts", previousPath: "src.ts", status: "renamed", additions: 1, deletions: 1 }],
  })
  service.gitStage.mockImplementationOnce(async () => {
    statusSnapshot.value = {
      ...statusSnapshot.value,
      repositories: [{
        ...statusSnapshot.value.repositories[0]!,
        changes: [
          { path: "new-name.ts", previousPath: "old-name.ts", kind: "staged", status: "renamed", additions: 1, deletions: 1 },
          { path: "unstaged.ts", kind: "staged", status: "modified", additions: 2, deletions: 0 },
        ],
      }],
    }
    return null
  })

  const wrapper = mount(SourceControlPanel, { global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // Unstaging a rename passes both previousPath and path.
  await wrapper.get('[data-sc-file="new-name.ts"] [data-sc-unstage-file]').trigger("click")
  await flushPromises()
  expect(service.gitUnstage).toHaveBeenCalledWith({ sessionId: "30", repositoryId: "repo-1", expectedCheckout: { branch: "main", head: "1".repeat(40) }, paths: ["old-name.ts", "new-name.ts"] })

  // Opening unstaged.ts and staging it migrates the open preview to the staged entry.
  await wrapper.get('[data-sc-file="unstaged.ts"] button').trigger("click")
  await flushPromises()
  expect(service.gitDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "unstaged.ts", kind: "unstaged" }))
  await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-stage-file]').trigger("click")
  await flushPromises()
  expect(service.gitDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "unstaged.ts", kind: "staged" }))

  // Selecting a renamed commit file forwards previousPath.
  await wrapper.get('[data-sc-commit="1111111111111111111111111111111111111111"] button').trigger("click")
  await flushPromises()
  await wrapper.get('[data-sc-commit-file="dest.ts"]').trigger("click")
  await flushPromises()
  expect(service.gitCommitDiff).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    oid: "1111111111111111111111111111111111111111",
    path: "dest.ts",
    previousPath: "src.ts",
  })
})

test("blocks Ctrl+Shift+Enter commit-and-push on detached HEAD and clamps wide commit graph lanes", async () => {
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      branch: null,
    }],
  }
  const parentOids = Array.from({ length: 12 }, (_, index) => `${(index + 1).toString(16).padStart(40, "a")}`)
  logResult.value = {
    repositoryId: "repo-1",
    scope: "all",
    head: "0".repeat(40),
    commits: [
      { oid: "0".repeat(40), parents: parentOids, authorName: "Alice", authorEmail: "a@example.invalid", authoredAt: 1_700_000_000, subject: "octopus", refs: [] },
      ...parentOids.map((oid, index) => ({
        oid,
        parents: [],
        authorName: "Alice",
        authorEmail: "a@example.invalid",
        authoredAt: 1_700_000_000 - index,
        subject: `branch ${index}`,
        refs: [],
      })),
    ],
    hasMore: false,
  }

  const wrapper = mount(SourceControlPanel, { global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  const input = wrapper.get("[data-sc-commit-input]")
  await input.setValue("feat: detached")
  await input.trigger("keydown", { key: "Enter", ctrlKey: true, shiftKey: true })
  await flushPromises()
  expect(service.gitCommit).not.toHaveBeenCalled()

  const svgs = wrapper.findAll("[data-sc-commit] svg")
  expect(svgs.length).toBeGreaterThan(0)
  for (const svg of svgs) {
    const width = Number(svg.attributes("width"))
    expect(width).toBeLessThanOrEqual(112)
    expect(svg.classes()).toContain("overflow-hidden")
    for (const circle of svg.findAll("circle")) {
      expect(Number(circle.attributes("cx"))).toBeLessThanOrEqual(width)
    }
  }
})

test("keeps rename preview on destination path after unstaging and preserves preview across status errors", async () => {
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      changes: [
        { path: "new-name.ts", previousPath: "old-name.ts", kind: "staged", status: "renamed", additions: 1, deletions: 0 },
      ],
    }],
  }
  service.gitUnstage.mockImplementationOnce(async () => {
    statusSnapshot.value = {
      ...statusSnapshot.value,
      repositories: [{
        ...statusSnapshot.value.repositories[0]!,
        // Deleted previousPath appears before the untracked destination path.
        changes: [
          { path: "old-name.ts", kind: "unstaged", status: "deleted", additions: 0, deletions: 1 },
          { path: "new-name.ts", kind: "untracked", status: "untracked", additions: 1, deletions: 0 },
        ],
      }],
    }
    return null
  })

  const wrapper = mount(SourceControlPanel, { global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // Open staged rename preview, then unstage it.
  await wrapper.get('[data-sc-file="new-name.ts"] button').trigger("click")
  await flushPromises()
  expect(service.gitDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "new-name.ts", kind: "staged" }))

  service.gitDiff.mockClear()
  await wrapper.get('[data-sc-file="new-name.ts"] [data-sc-unstage-file]').trigger("click")
  await flushPromises()
  expect(service.gitDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "new-name.ts", kind: "untracked" }))
  expect(service.gitDiff).not.toHaveBeenCalledWith(expect.objectContaining({ path: "old-name.ts" }))

  // A transient repository status error returning empty changes must not close the open preview.
  const goodSnapshot = statusSnapshot.value
  service.gitStatus.mockResolvedValueOnce({
    ...goodSnapshot,
    repositories: [{
      ...goodSnapshot.repositories[0]!,
      changes: [],
      error: "git status failed temporarily",
    }],
  })
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview]").exists()).toBe(true)
  expect(wrapper.get("[data-sc-file-preview]").text()).toContain("new-name.ts")

  // Next successful status keeps the preview open and refreshed.
  service.gitDiff.mockClear()
  service.gitStatus.mockResolvedValueOnce(goodSnapshot)
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview]").exists()).toBe(true)
  expect(service.gitDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "new-name.ts", kind: "untracked" }))

  // A count-only truncation warning (changesIncomplete: false) still closes a disappeared preview.
  service.gitStatus.mockResolvedValueOnce({
    ...goodSnapshot,
    repositories: [{
      ...goodSnapshot.repositories[0]!,
      changes: [],
      changesIncomplete: false,
      error: "Some change counts are unavailable because this checkout has too many changes",
    }],
  })
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview]").exists()).toBe(false)
})

test("supports operation abort and per-file discard with confirmation plus fetch and fast-forward pull", async () => {
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      behind: 2,
      operationState: "merge",
      changes: [
        { path: "conflict.ts", kind: "unstaged", status: "conflicted", additions: null, deletions: null },
        { path: "vendor/nested-repo/", kind: "untracked", status: "untracked", additions: null, deletions: null },
        { path: "unstaged.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 1 },
        { path: "staged.ts", kind: "staged", status: "modified", additions: 1, deletions: 0 },
      ],
    }],
  }

  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // Discard is hidden on conflicted, staged, and trailing-slash nested-repo entries, shown on unstaged/untracked files, and Pull is disabled while merge is active.
  expect(wrapper.get('[data-sc-file="conflict.ts"]').find("[data-sc-discard-file]").exists()).toBe(false)
  const nestedRow = wrapper.get('[data-sc-file="vendor/nested-repo/"]')
  expect(nestedRow.find("[data-sc-discard-file]").exists()).toBe(false)
  expect(nestedRow.text()).toContain("nested-repo")
  expect(nestedRow.text()).toContain("vendor")
  expect(wrapper.get('[data-sc-group="staged"]').find("[data-sc-discard-file]").exists()).toBe(false)
  expect(wrapper.get('[data-sc-file="unstaged.ts"]').find("[data-sc-discard-file]").exists()).toBe(true)
  expect(wrapper.get<HTMLButtonElement>("[data-sc-pull-button]").element.disabled).toBe(true)

  // Abort merge opens confirmation dialog with initial focus on Cancel and runs gitAbort on confirm.
  await wrapper.get("[data-sc-abort-operation]").trigger("click")
  await flushPromises()
  expect(service.gitAbort).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(document.body.querySelector("[data-sc-cancel-confirm]"))
  document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-abort]")!.click()
  await flushPromises()
  expect(service.gitAbort).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
  })

  // Update snapshot to post-abort state and test Discard confirmation + Fetch + Pull.
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      behind: 2,
      operationState: null,
      changes: [{ path: "unstaged.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 1 }],
    }],
  }
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()

  await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-discard-file]').trigger("click")
  await flushPromises()
  expect(service.gitDiscard).not.toHaveBeenCalled()
  document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-discard]")!.click()
  await flushPromises()
  expect(service.gitDiscard).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
    path: "unstaged.ts",
    kind: "unstaged",
  })

  await wrapper.get("[data-sc-fetch-button]").trigger("click")
  await flushPromises()
  expect(service.gitFetch).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
  })

  await wrapper.get("[data-sc-pull-button]").trigger("click")
  await flushPromises()
  expect(service.gitPull).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
  })
})

type RepoKey = "A" | "B"
interface UiGitStep {
  op: string
  selected: RepoKey
  epoch: number
  target: "" | RepoKey
  owner: number
  phase: string
  checkout: number
  expected: number
  committed: number
  pushed: number
  activeOp: boolean
  lastWrite: "" | RepoKey
  writeEpoch: number
  logPending: boolean
  status: number
  diff: number
  dirty: boolean
}

const headOid = (n: number) => n.toString(16).padStart(40, "0")
const repoIdOf = (key: RepoKey) => (key === "A" ? "repo-1" : "repo-2")
const repoKeyOf = (id: string): RepoKey => (id === "repo-1" ? "A" : "B")

function installQuintHarness() {
  const daemon = {
    checkout: 0,
    committed: -1,
    pushed: -1,
    activeOp: false,
    workspaceTrusted: false,
    lastWrite: "" as "" | RepoKey,
    statusVersion: 0,
    logPending: true,
  }
  let logGate = Promise.withResolvers<void>()
  let stageGate = Promise.withResolvers<void>()
  let commitReplyGate = Promise.withResolvers<void>()
  let pullGate = Promise.withResolvers<void>()
  let nextDiffGateVersion: number | null = null
  let queuedDiffGateVersion: number | null = null
  let inFlightDiff: { version: number; request: GitDiffRequest; gate: PromiseWithResolvers<GitFileDiff> } | null = null

  const assertExpectedCheckout = (expected?: GitCheckout) => {
    if (!expected) return
    if (expected.branch !== "main" || expected.head !== headOid(daemon.checkout)
      || (expected.operationState !== undefined && expected.operationState !== (daemon.activeOp ? "merge" : null))) {
      throw new Error("Git checkout changed. Review the current branch and changes before trying again.")
    }
  }
  const changes = Array.from({ length: 6 }, (_, i) => ({
    path: i === 0 ? "unstaged.ts" : `unstaged-${i}.ts`,
    kind: "unstaged" as const,
    status: "modified" as const,
    additions: 2,
    deletions: 1,
  }))

  service.gitStatus.mockImplementation(async () => {
    const operationState: GitOperationState | null = daemon.activeOp ? "merge" : null
    const common = {
      branch: "main",
      head: headOid(daemon.checkout),
      upstream: "origin/main",
      ahead: 1,
      behind: 1,
      operationState,
      changes,
    }
    return {
      sessionId: "30",
      workspaceTrusted: daemon.workspaceTrusted,
      directories: [{ path: "/a", repositoryId: "repo-1" }, { path: "/b", repositoryId: "repo-2" }],
      repositories: [
        { id: "repo-1", root: "/a", ...common },
        { id: "repo-2", root: "/b", ...common },
      ],
    }
  })
  service.gitDiff.mockImplementation((request?: GitDiffRequest) => {
    const req = request ?? { sessionId: "30", repositoryId: "repo-1", path: "unstaged.ts", kind: "unstaged" as const }
    const gatedVersion = nextDiffGateVersion
    if (gatedVersion !== null) {
      nextDiffGateVersion = null
      const gate = Promise.withResolvers<GitFileDiff>()
      inFlightDiff = { version: gatedVersion, request: req, gate }
      return gate.promise
    }
    return Promise.resolve({
      ...req,
      patch: `@@ -1 +1 @@\n-v0\n+v${daemon.statusVersion}\n`,
      binary: false,
      truncated: false,
    })
  })
  service.gitStage.mockImplementation(async (request?: GitStageRequest) => {
    assertExpectedCheckout(request?.expectedCheckout)
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    await stageGate.promise
    return null
  })
  service.gitCommit.mockImplementation(async (request?: GitCommitRequest) => {
    assertExpectedCheckout(request?.expectedCheckout)
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    daemon.checkout += 1
    daemon.committed = daemon.checkout
    const oid = headOid(daemon.checkout)
    await commitReplyGate.promise
    return { oid, summary: request?.message ?? "" }
  })
  service.gitPush.mockImplementation(async (request?: GitPushRequest) => {
    assertExpectedCheckout(request?.expectedCheckout)
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    daemon.pushed = daemon.checkout
    return { remote: "origin", branch: "main" }
  })
  service.gitPull.mockImplementation(async (request?: GitPullRequest) => {
    await pullGate.promise
    assertExpectedCheckout(request?.expectedCheckout)
    if (daemon.activeOp) throw new Error("Finish or abort the active Git merge before pulling.")
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    daemon.checkout += 1
    return { remote: "origin", branch: "main", head: headOid(daemon.checkout) }
  })
  service.gitDiscard.mockImplementation(async (request?: GitDiscardRequest) => {
    assertExpectedCheckout(request?.expectedCheckout)
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    return null
  })
  service.gitAbort.mockImplementation(async (request?: GitAbortRequest) => {
    assertExpectedCheckout(request?.expectedCheckout)
    if (!daemon.activeOp) throw new Error("No Git merge, rebase, cherry-pick, or revert is currently in progress.")
    daemon.lastWrite = repoKeyOf(request?.repositoryId ?? "repo-1")
    daemon.activeOp = false
    return { operation: "merge" as const }
  })
  service.gitLog.mockImplementation(async () => {
    if (daemon.logPending) await logGate.promise
    return { repositoryId: "repo-1", scope: "head", head: headOid(daemon.checkout), commits: [], hasMore: false }
  })
  fleet.updateWorkspace.mockImplementation(async (_id: string, _name: string, _dirs: { path: string }[], trusted?: boolean) => {
    if (trusted !== undefined) {
      context.value.workspace.trusted = trusted
      daemon.workspaceTrusted = trusted
    }
  })

  onTestFinished(() => {
    logGate.resolve()
    stageGate.resolve()
    commitReplyGate.resolve()
    pullGate.resolve()
    if (inFlightDiff) {
      inFlightDiff.gate.resolve({ ...inFlightDiff.request, patch: "", binary: false, truncated: false })
      inFlightDiff = null
    }
    service.gitStatus.mockImplementation(async () => statusSnapshot.value)
    service.gitDiff.mockImplementation(async () => ({ sessionId: "30", repositoryId: "repo-1", path: "staged.ts", kind: "staged", patch: "", binary: false, truncated: false }))
    service.gitStage.mockImplementation(async () => null)
    service.gitCommit.mockImplementation(async () => ({ oid: "2".repeat(40), summary: "feat: test" }))
    service.gitPush.mockImplementation(async () => ({ remote: "origin", branch: "main" }))
    service.gitPull.mockImplementation(async () => ({ remote: "origin", branch: "main", head: "3".repeat(40) }))
    service.gitDiscard.mockImplementation(async () => null)
    service.gitAbort.mockImplementation(async () => ({ operation: "merge" as const }))
    service.gitLog.mockImplementation(async () => logResult.value)
    fleet.updateWorkspace.mockImplementation(async (_id: string, _name: string, _dirs: { path: string }[], trusted?: boolean) => {
      if (trusted !== undefined) {
        context.value.workspace.trusted = trusted
        statusSnapshot.value = { ...statusSnapshot.value, workspaceTrusted: trusted }
      }
    })
  })

  return {
    daemon,
    resetStageGate: () => { stageGate = Promise.withResolvers<void>() },
    resolveStageGate: () => stageGate.resolve(),
    resetCommitGate: () => { commitReplyGate = Promise.withResolvers<void>() },
    resolveCommitGate: () => commitReplyGate.resolve(),
    resetPullGate: () => { pullGate = Promise.withResolvers<void>() },
    resolvePullGate: () => pullGate.resolve(),
    resolveLogGate: () => logGate.resolve(),
    queueStatusDiff: (version: number) => {
      if (inFlightDiff === null) nextDiffGateVersion = version
      else queuedDiffGateVersion = version
    },
    completeDiff: () => {
      const current = inFlightDiff
      expect(current).not.toBeNull()
      inFlightDiff = null
      if (queuedDiffGateVersion !== null) {
        nextDiffGateVersion = queuedDiffGateVersion
        queuedDiffGateVersion = null
      }
      current!.gate.resolve({
        ...current!.request,
        patch: `@@ -1 +1 @@\n-v0\n+v${current!.version}\n`,
        binary: false,
        truncated: false,
      })
    },
    cancelAbandonedDiff: () => {
      if (inFlightDiff) {
        const abandoned = inFlightDiff
        inFlightDiff = null
        abandoned.gate.resolve({ ...abandoned.request, patch: "", binary: false, truncated: false })
      }
      nextDiffGateVersion = null
      queuedDiffGateVersion = null
    },
    inFlightVersion: () => inFlightDiff?.version ?? null,
    hasQueuedDiff: () => queuedDiffGateVersion !== null,
  }
}

test("cancels pending discard and abort confirmation dialogs on repository switch and fences moved HEAD", async () => {
  const { daemon } = installQuintHarness()
  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-discard-file]').trigger("click")
  await flushPromises()
  expect(document.body.querySelector("[data-sc-confirm-discard]")).not.toBeNull()
  await wrapper.get("[data-sc-repo-select]").setValue("repo-2")
  await flushPromises()
  expect(document.body.querySelector("[data-sc-confirm-discard]")).toBeNull()
  expect(service.gitDiscard).not.toHaveBeenCalled()

  await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-discard-file]').trigger("click")
  await flushPromises()
  daemon.checkout = 1
  document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-discard]")!.click()
  await flushPromises()
  expect(daemon.lastWrite).toBe("")
  expect(wrapper.get("[data-sc-error]").text()).toContain("Git checkout changed")

  daemon.activeOp = true
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  await wrapper.get("[data-sc-abort-operation]").trigger("click")
  await flushPromises()
  expect(document.body.querySelector("[data-sc-confirm-abort]")).not.toBeNull()
  await wrapper.get("[data-sc-repo-select]").setValue("repo-1")
  await flushPromises()
  expect(document.body.querySelector("[data-sc-confirm-abort]")).toBeNull()
  expect(service.gitAbort).not.toHaveBeenCalled()
})

for (const { file, steps } of quintTraces<UiGitStep>("ui_git")) {
  test(`Quint Source Control ${file}`, async () => {
    const h = installQuintHarness()
    const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
    unmount = () => wrapper.unmount()
    await flushPromises()

    let prevPhase = "idle"
    const syncSnapshot = async () => {
      await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
      await flushPromises()
    }

    for (const step of steps) {
      switch (step.op) {
        case "start": {
          h.daemon.lastWrite = ""
          h.resetStageGate()
          h.resetCommitGate()
          await syncSnapshot()
          const input = wrapper.get("[data-sc-commit-input]")
          await input.setValue("feat: quint commit")
          await input.trigger("keydown", { key: "Enter", ctrlKey: true, shiftKey: true })
          break
        }
        case "startPull": {
          h.daemon.lastWrite = ""
          h.resetPullGate()
          await syncSnapshot()
          await wrapper.get("[data-sc-pull-button]").trigger("click")
          break
        }
        case "startDiscard": {
          h.daemon.lastWrite = ""
          await syncSnapshot()
          await wrapper.get('[data-sc-file="unstaged.ts"] [data-sc-discard-file]').trigger("click")
          break
        }
        case "startAbort": {
          h.daemon.lastWrite = ""
          await syncSnapshot()
          await wrapper.get("[data-sc-abort-operation]").trigger("click")
          break
        }
        case "navigate": {
          await wrapper.get("[data-sc-repo-select]").setValue(repoIdOf(step.selected))
          h.cancelAbandonedDiff()
          break
        }
        case "moveHead": {
          h.daemon.checkout += 1
          break
        }
        case "enterOp": {
          h.daemon.activeOp = true
          break
        }
        case "advance": {
          if (prevPhase === "trust") document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-trust]")?.click()
          else if (prevPhase === "stage") h.resolveStageGate()
          else if (prevPhase === "commit") h.resolveCommitGate()
          else if (prevPhase === "pull") h.resolvePullGate()
          else if (prevPhase === "discard") document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-discard]")?.click()
          else if (prevPhase === "abort") document.body.querySelector<HTMLButtonElement>("[data-sc-confirm-abort]")?.click()
          break
        }
        case "logResult": {
          h.daemon.logPending = false
          h.resolveLogGate()
          break
        }
        case "statusResult": {
          h.daemon.statusVersion = step.status
          h.queueStatusDiff(step.status)
          await syncSnapshot()
          if (!wrapper.find("[data-sc-file-preview]").exists()) {
            await wrapper.get('[data-sc-file="unstaged.ts"] button').trigger("click")
          }
          break
        }
        case "diffResult": {
          h.completeDiff()
          break
        }
        default:
          throw new Error(`Unknown ui_git step: ${step.op}`)
      }
      await flushPromises()
      if (step.phase === "done" && !wrapper.find("[data-sc-file-preview]").exists()) {
        h.cancelAbandonedDiff()
      }
      prevPhase = step.phase

      expect(wrapper.get<HTMLSelectElement>("[data-sc-repo-select]").element.value).toBe(repoIdOf(step.selected))
      expect(h.daemon.checkout).toBe(step.checkout)
      expect(h.daemon.committed).toBe(step.committed)
      expect(h.daemon.pushed).toBe(step.pushed)
      expect(h.daemon.activeOp).toBe(step.activeOp)
      expect(h.daemon.lastWrite).toBe(step.lastWrite)
      if (step.diff === -1) {
        expect(h.inFlightVersion()).toBeNull()
        expect(h.hasQueuedDiff()).toBe(false)
        if (wrapper.find("[data-sc-file-preview]").exists()) {
          expect(wrapper.get("[data-sc-file-preview]").text()).toContain(`+v${step.status}`)
        }
      } else {
        expect(h.inFlightVersion()).toBe(step.diff)
        expect(h.hasQueuedDiff()).toBe(step.dirty)
      }
    }
  })
}

test("shares one diff worker across Source Control and Commit Graph, omits includeContext, folds large diffs, and virtualizes long commit graphs", async () => {
  class StubDiffWorker {
    static instances: StubDiffWorker[] = []
    onmessage!: (event: MessageEvent<GitDiffBundle | null>) => void
    onerror!: () => void
    terminate = vi.fn()
    constructor() {
      StubDiffWorker.instances.push(this)
    }
    postMessage(source: GitDiffSource) {
      const data = structuredClone(buildGitDiffBundle(structuredClone(source)))
      this.onmessage(new MessageEvent("message", { data }))
    }
  }
  vi.stubGlobal("Worker", StubDiffWorker)
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(280)
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(360)
  vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.hasAttribute("data-index") ? 28 : 280
  })
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const height = this.hasAttribute("data-index") ? 28 : 280
    return new DOMRect(0, 0, 360, height)
  })

  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      changes: [
        { path: "small.ts", kind: "staged", status: "modified", additions: 1, deletions: 0 },
        { path: "big.ts", kind: "staged", status: "modified", additions: 140, deletions: 10 },
        { path: "big.ts", kind: "unstaged", status: "modified", additions: 150, deletions: 5 },
        { path: "dist/logo.png", kind: "unstaged", status: "deleted", additions: null, deletions: null },
      ],
    }],
  }
  service.gitDiff.mockImplementation(async (req?: GitDiffRequest) => ({
    sessionId: "30",
    repositoryId: "repo-1",
    path: req?.path ?? "small.ts",
    kind: req?.kind ?? "staged",
    patch: req?.path.endsWith(".png")
      ? ""
      : `diff --git a/${req?.path ?? "small.ts"} b/${req?.path ?? "small.ts"}\n--- /dev/null\n+++ b/${req?.path ?? "small.ts"}\n@@ -0,0 +1 @@\n+export const ok = true\n`,
    binary: Boolean(req?.path.endsWith(".png")),
    truncated: false,
  }))
  onTestFinished(() => {
    service.gitDiff.mockImplementation(async () => ({ sessionId: "30", repositoryId: "repo-1", path: "staged.ts", kind: "staged", patch: "", binary: false, truncated: false }))
  })
  const manyCommits = Array.from({ length: 90 }, (_, index) => ({
    oid: `${(index + 1).toString(16).padStart(40, "c")}`,
    parents: index < 89 ? [`${(index + 2).toString(16).padStart(40, "c")}`] : [],
    authorName: "Alice",
    authorEmail: "alice@example.invalid",
    authoredAt: 1_700_000_000 - index * 60,
    subject: `commit ${index + 1}`,
    refs: index === 0 ? [{ kind: "head" as const, name: "HEAD" }, { kind: "local" as const, name: "main" }] : [],
  }))
  logResult.value = {
    repositoryId: "repo-1",
    scope: "head",
    head: manyCommits[0]!.oid,
    commits: manyCommits,
    hasMore: false,
  }
  service.gitCommitDetail.mockResolvedValueOnce({
    ...detailResult,
    oid: manyCommits[0]!.oid,
    files: [
      { path: "staged.ts", status: "added", additions: 1, deletions: 0 },
      { path: "huge.ts", status: "modified", additions: 130, deletions: 20 },
    ],
  })

  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // Commit graph virtualizes 90 commits via @tanstack/vue-virtual with absolute row positioning.
  const renderedCommits = wrapper.findAll("[data-sc-commit]")
  expect(renderedCommits.length).toBeGreaterThan(0)
  expect(renderedCommits.length).toBeLessThan(manyCommits.length)
  expect(renderedCommits[0]!.attributes("style")).toContain("position: absolute")

  // Selecting a large diff omits includeContext and folds behind Load diff until explicitly requested.
  await wrapper.get('[data-sc-group="staged"] [data-sc-file="big.ts"] button').trigger("click")
  await flushPromises()
  expect(service.gitDiff).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    path: "big.ts",
    kind: "staged",
    mode: "uncommitted",
  })
  expect(wrapper.find("[data-sc-file-preview] [data-git-diff-prompt]").exists()).toBe(true)
  expect(StubDiffWorker.instances).toHaveLength(0)
  await wrapper.get("[data-sc-file-preview] [data-git-load-diff]").trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview] [data-git-diff-prompt]").exists()).toBe(false)
  expect(StubDiffWorker.instances).toHaveLength(1)

  // Switching from staged big.ts to unstaged big.ts resets forceLoad back to the collapse prompt.
  await wrapper.get('[data-sc-group="unstaged"] [data-sc-file="big.ts"] button').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview] [data-git-diff-prompt]").exists()).toBe(true)

  // Binary deleted/generated files skip the Load diff prompt and render binary notice directly.
  await wrapper.get('[data-sc-file="dist/logo.png"] button').trigger("click")
  await flushPromises()
  expect(wrapper.find("[data-sc-file-preview] [data-git-diff-prompt]").exists()).toBe(false)

  // Opening a commit file diff in CommitGraphView reuses SourceControlPanel's single worker.
  await wrapper.get(`[data-sc-commit="${manyCommits[0]!.oid}"] button`).trigger("click")
  await flushPromises()
  await wrapper.get('[data-sc-commit-file="huge.ts"]').trigger("click")
  await flushPromises()
  expect(wrapper.find(`[data-sc-commit="${manyCommits[0]!.oid}"] [data-git-diff-prompt]`).exists()).toBe(true)
  await wrapper.get('[data-sc-commit-file="staged.ts"]').trigger("click")
  await flushPromises()
  expect(StubDiffWorker.instances).toHaveLength(1)

  wrapper.unmount()
  unmount = undefined
  expect(StubDiffWorker.instances[0]!.terminate).toHaveBeenCalledOnce()

  // Standalone CommitGraphView (without :prepare prop) falls back to its own diff worker,
  // keeps an expanded commit mounted with position: absolute when scrolled off-screen,
  // and immediately unpins/re-pins when selectedOid changes while scrolled.
  const standalone = mount(CommitGraphView, {
    attachTo: document.body,
    props: {
      sessionId: "30",
      repositoryId: "repo-1",
      commits: manyCommits,
      scope: "head",
      selectedOid: manyCommits[0]!.oid,
      detail: { ...detailResult, oid: manyCommits[0]!.oid },
      selectedFilePath: "staged.ts",
      fileDiff: { ...fileDiffResult, oid: manyCommits[0]!.oid },
    },
    global: { plugins: [pinia!, i18n] },
  })
  unmount = () => standalone.unmount()
  await flushPromises()
  expect(StubDiffWorker.instances).toHaveLength(2)

  const commitViewport = standalone.get<HTMLElement>("[data-reka-scroll-area-viewport]").element
  commitViewport.scrollTop = 1400
  commitViewport.dispatchEvent(new Event("scroll"))
  await flushPromises()

  // Commit 0 is far above the scrolled window (around index 50), yet stays mounted while selected.
  const pinnedRow = standalone.find(`[data-sc-commit="${manyCommits[0]!.oid}"]`)
  expect(pinnedRow.exists()).toBe(true)
  expect(pinnedRow.attributes("style")).toContain("position: absolute")
  expect(standalone.find(`[data-sc-commit="${manyCommits[50]!.oid}"]`).exists()).toBe(true)
  expect(standalone.find(`[data-sc-commit="${manyCommits[85]!.oid}"]`).exists()).toBe(false)

  // Switching selectedOid to another off-screen row while scrollTop/count/startIndex/endIndex
  // stay unchanged invalidates rangeExtractor memoization: unpins row 0 and mounts row 85.
  await standalone.setProps({
    selectedOid: manyCommits[85]!.oid,
    detail: { ...detailResult, oid: manyCommits[85]!.oid },
    fileDiff: { ...fileDiffResult, oid: manyCommits[85]!.oid },
  })
  await flushPromises()
  expect(standalone.find(`[data-sc-commit="${manyCommits[0]!.oid}"]`).exists()).toBe(false)
  const repinnedRow = standalone.find(`[data-sc-commit="${manyCommits[85]!.oid}"]`)
  expect(repinnedRow.exists()).toBe(true)
  expect(repinnedRow.attributes("style")).toContain("position: absolute")
})

test("isolates merge conflicts, blocks Stage All & Commit while conflicts exist, and allows single-file conflict staging", async () => {
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      operationState: "merge",
      changes: [
        { path: "conflict.ts", kind: "unstaged", status: "conflicted", additions: null, deletions: null },
        { path: "unstaged.ts", kind: "unstaged", status: "modified", additions: 2, deletions: 1 },
      ],
    }],
  }

  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // Conflicted file is isolated in its own group without group-stage control.
  const conflictGroup = wrapper.get('[data-sc-group="conflicted"]')
  expect(conflictGroup.find('[data-sc-file="conflict.ts"]').exists()).toBe(true)
  expect(conflictGroup.find("[data-sc-stage-group]").exists()).toBe(false)
  expect(conflictGroup.find("[data-sc-stage-file]").exists()).toBe(true)

  // Commit button and Ctrl+Enter are blocked while conflicts exist.
  expect(wrapper.find("[data-sc-conflicts-banner]").exists()).toBe(true)
  await wrapper.get("[data-sc-commit-input]").setValue("attempt conflicted commit")
  expect(wrapper.get<HTMLButtonElement>("[data-sc-commit-submit]").element.disabled).toBe(true)
  expect(wrapper.get("[data-sc-commit-submit]").text()).toBe("Commit")
  await wrapper.get("[data-sc-commit-input]").trigger("keydown", { key: "Enter", ctrlKey: true })
  await flushPromises()
  expect(service.gitCommit).not.toHaveBeenCalled()
  expect(service.gitStage).not.toHaveBeenCalled()

  // Single-file staging on a resolved conflict stages only that path.
  await conflictGroup.get('[data-sc-file="conflict.ts"] [data-sc-stage-file]').trigger("click")
  await flushPromises()
  expect(service.gitStage).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
    paths: ["conflict.ts"],
  })

  // Resolving all conflicts to match HEAD ("ours", stagedCount=0) during an active merge
  // enables committing the merge directly without running git add -A on unrelated unstaged files,
  // and keeps Amend disabled during the active merge.
  service.gitStage.mockClear()
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: true,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      operationState: "merge",
      changes: [
        { path: "unrelated-unstaged.ts", kind: "unstaged", status: "modified", additions: 1, deletions: 0 },
      ],
    }],
  }
  await wrapper.get('button[aria-label="Refresh Git changes"]').trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-sc-amend-checkbox]").attributes("disabled")).toBeDefined()
  expect(wrapper.get("[data-sc-commit-submit]").text()).toBe("Commit")
  expect(wrapper.get<HTMLButtonElement>("[data-sc-commit-submit]").element.disabled).toBe(false)
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  expect(service.gitStage).not.toHaveBeenCalled()
  expect(service.gitCommit).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-1",
    expectedCheckout: { branch: "main", head: "1".repeat(40), operationState: "merge" },
    message: "attempt conflicted commit",
  })
})

test("workspace-less directory sessions commit directly without workspace trust deadlock", async () => {
  ;(context.value as { workspace?: typeof defaultWorkspace }).workspace = undefined
  fleet.findWorkspace.mockReturnValueOnce(null as unknown as ReturnType<typeof fleet.findWorkspace>)
  statusSnapshot.value = {
    ...statusSnapshot.value,
    workspaceTrusted: false,
    repositories: [{
      ...statusSnapshot.value.repositories[0]!,
      changes: [
        { path: "staged.ts", kind: "staged", status: "modified", additions: 3, deletions: 1 },
      ],
    }],
  }

  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  expect(wrapper.find("[data-sc-untrusted-banner]").exists()).toBe(true)
  expect(wrapper.find("[data-sc-trust-button]").exists()).toBe(false)
  await wrapper.get("[data-sc-commit-input]").setValue("feat: directory commit")
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  expect(service.gitCommit).toHaveBeenCalledWith(expect.objectContaining({ message: "feat: directory commit" }))
})

test("trusted workspace session with external checkout and non-Git folder shows per-repo hook banner without trust modal loop", async () => {
  context.value.workspace = {
    id: "ws-1",
    name: "Demo",
    trusted: true,
    directories: [{ path: "/repo" }, { path: "/notes" }],
  }
  statusSnapshot.value = {
    sessionId: "30",
    workspaceTrusted: true,
    directories: [
      { path: "/external", repositoryId: "repo-ext" },
      { path: "/repo", repositoryId: "repo-1" },
      { path: "/notes", repositoryId: null },
    ],
    repositories: [
      {
        id: "repo-ext",
        root: "/external",
        branch: "main",
        head: "1".repeat(40),
        upstream: "origin/main",
        ahead: 1,
        behind: 0,
        operationState: null,
        hooksTrusted: false,
        changes: [
          { path: "ext.ts", kind: "staged", status: "modified", additions: 1, deletions: 0 },
        ],
      },
      {
        ...statusSnapshot.value.repositories[0]!,
        hooksTrusted: true,
      },
    ],
  }

  const wrapper = mount(SourceControlPanel, { attachTo: document.body, global: { plugins: [pinia!, i18n] } })
  unmount = () => wrapper.unmount()
  await flushPromises()

  // External checkout inside an already-trusted Workspace shows the hookless banner without [Trust]
  // and commits/pushes directly without re-opening the "Trust this workspace?" dialog.
  expect(wrapper.find("[data-sc-untrusted-banner]").exists()).toBe(true)
  expect(wrapper.get("[data-sc-untrusted-banner]").text()).toContain(
    "Local Git hooks are disabled for repositories outside a trusted workspace.",
  )
  expect(wrapper.find("[data-sc-trust-button]").exists()).toBe(false)

  await wrapper.get("[data-sc-commit-input]").setValue("feat: external checkout commit")
  await wrapper.get("form").trigger("submit")
  await flushPromises()
  expect(fleet.updateWorkspace).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain("Trust this workspace?")
  expect(service.gitCommit).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-ext",
    expectedCheckout: { branch: "main", head: "1".repeat(40), operationState: null },
    message: "feat: external checkout commit",
  })

  await wrapper.get("[data-sc-push-button]").trigger("click")
  await flushPromises()
  expect(fleet.updateWorkspace).not.toHaveBeenCalled()
  expect(service.gitPush).toHaveBeenCalledWith({
    sessionId: "30",
    repositoryId: "repo-ext",
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
  })

  // Switching to the trusted Workspace repository hides the hookless banner.
  await wrapper.get("[data-sc-repo-select]").setValue("repo-1")
  await flushPromises()
  expect(wrapper.find("[data-sc-untrusted-banner]").exists()).toBe(false)
})
