import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { reactive, ref } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { GitCommitDetail, GitCommitFileDiff, GitLogResult, GitStatusSnapshot } from "@deskfleet/protocol/git"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { agentSnapshot } from "../../test/agent.ts"
import { deferred } from "../../test/desktop-media.ts"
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
  gitDiff: vi.fn(async () => ({ sessionId: "30", repositoryId: "repo-1", path: "staged.ts", kind: "staged", patch: "", binary: false, truncated: false })),
  gitStage: vi.fn(async () => null),
  gitUnstage: vi.fn(async () => null),
  gitCommit: vi.fn(async () => ({ oid: "2222222222222222222222222222222222222222", summary: "feat: test" })),
  gitPush: vi.fn(async () => ({ remote: "origin", branch: "main" })),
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

beforeEach(() => {
  window.localStorage.clear()
  pinia = createPinia()
  context.value.session.id = "30"
  context.value.workspace.trusted = false
  statusSnapshot.value = initialStatus
  service.sessions["30"] = agentSnapshot().session
  vi.clearAllMocks()
})

afterEach(async () => {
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
    expectedCheckout: { branch: "main", head: "1".repeat(40) },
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
