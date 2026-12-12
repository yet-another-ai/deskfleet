import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import type { GitPreparationSnapshot } from "@deskfleet/protocol/git"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import type { WorkspaceLocation } from "../../stores/fleet.ts"
import { deferred } from "../../test/desktop-media.ts"
import SessionPreparation from "./SessionPreparation.vue"
import SessionComposer from "./SessionComposer.vue"

const location: WorkspaceLocation = {
  machine: { id: "first-machine", name: "Host", local: true, online: true, desktop: true, workspaces: [], sessions: [], terminals: [] },
  workspace: { id: "1", name: "Workspace", directories: [{ path: "/repo" }], sessions: [], terminals: [] },
}
const ready: GitPreparationSnapshot = {
  workspaceId: "1", context: "worktree", status: "ready", repositories: [{ root: "/repo", branch: "main", changes: [] }],
  baseRevisions: [{ path: "/repo", revision: "a".repeat(40) }],
}
const dirty: GitPreparationSnapshot = {
  workspaceId: "1", context: "directory", status: "confirmation_required", confirmationToken: "observed-changes",
  repositories: [{ root: "/repo", branch: "main", changes: ["src/app.ts", "README.md"] }],
}
const cleanup: GitPreparationSnapshot = {
  workspaceId: "1", context: "directory", status: "cleanup_required", confirmationToken: "observed-conflicts",
  repositories: [{ root: "/repo", branch: "main", changes: [], untrackedToDelete: ["src/local.ts", "new\nfile"] }],
}
let pinia: ReturnType<typeof createPinia>
let wrapper: VueWrapper
afterEach(() => { wrapper?.unmount(); if (pinia) disposePinia(pinia); vi.restoreAllMocks() })
const page = () => new DOMWrapper(document.body)
function setup(context: "directory" | "worktree" = "worktree") {
  pinia = createPinia()
  const prepare = vi.spyOn(useAgentSessionsStore(pinia), "prepareGit")
  wrapper = mount(SessionPreparation, { props: { location, context }, attachTo: document.body, global: { plugins: [pinia, i18n] } })
  return prepare
}

test("preparation keeps pinned revisions across catalog refreshes and clears them when the execution context changes", async () => {
  const prepare = setup().mockResolvedValue(ready)
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenCalledExactlyOnceWith("1", "worktree")
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([ready.baseRevisions])
  expect(wrapper.emitted("update:branches")?.at(-1)).toEqual([["main"]])
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Ready")
  await wrapper.setProps({ location: structuredClone(location) })
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([ready.baseRevisions])
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Ready")
  await wrapper.setProps({ context: "directory" })
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([undefined])
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Prepare")
})

test("directory preparation lists changed files and cancellation never sends the destructive request", async () => {
  const prepare = setup("directory").mockResolvedValue(dirty)
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  expect(page().get('[role="dialog"]').text()).toContain("src/app.ts")
  expect(page().get('[role="dialog"]').text()).toContain("other sessions")
  expect(page().get('[role="dialog"]').text()).toContain("Untracked files will be kept.")
  await wrapper.setProps({ location: structuredClone(location) })
  expect(page().get('[role="dialog"]').text()).toContain("src/app.ts")
  expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeDefined()
  await page().get("[data-prepare-cancel]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeUndefined()
})

test("untracked conflicts alone require explicit confirmation and cancellation keeps the files", async () => {
  const locale = i18n.global.locale.value
  try {
    i18n.global.locale.value = "zh-cmn-Hans-CN"
    const prepare = setup("directory").mockResolvedValueOnce(cleanup)
    await wrapper.get("[data-prepare-session]").trigger("click")
    await flushPromises()
    const dialog = page().get('[role="dialog"]')
    expect(dialog.text()).toContain("删除冲突文件并准备开始？")
    expect(dialog.text()).toContain("永久删除")
    expect(dialog.text()).toContain("其他未跟踪文件会保留")
    expect(dialog.get("h3").text()).toBe("将删除的未跟踪文件")
    expect(dialog.findAll("li").map(item => item.text())).toEqual(["src/local.ts", '"new\\nfile"'])
    expect(dialog.get("[data-prepare-confirm]").text()).toBe("删除文件并准备")
    expect(document.activeElement).toBe(dialog.get("[data-prepare-cancel]").element)
    await dialog.get("[data-prepare-cancel]").trigger("click")
    await flushPromises()
    expect(prepare).toHaveBeenCalledExactlyOnceWith("1", "directory")
    expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeUndefined()
  } finally { i18n.global.locale.value = locale }
})

test("cleanup shows hidden characters without confusing filenames with literal escape sequences", async () => {
  setup("directory").mockResolvedValueOnce({ ...cleanup, repositories: [{
    root: "/repo\u200f", branch: "ma\u200din",
    untrackedToDelete: ["report\u202egnp.txt", "a\u200bb", "a\\u200bb", "a\u0085b", "资料.txt"],
    changes: ["a\u2066b\u2069", "a\u2028b", "a\u034fb", "a\u{e0001}b"],
  }] })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.text()).toContain('"/repo\\u200f" → "ma\\u200din"')
  expect(dialog.findAll("li").map(item => item.text())).toEqual([
    '"report\\u202egnp.txt"', '"a\\u200bb"', "a\\u200bb", '"a\\u0085b"', "资料.txt",
    '"a\\u2066b\\u2069"', '"a\\u2028b"', '"a\\u034fb"', '"a\\u{e0001}b"',
  ])
  await dialog.get("[data-prepare-cancel]").trigger("click")
  await flushPromises()
})

test("new conflicts require separate approval even after tracked edits were confirmed", async () => {
  const prepare = setup("directory").mockResolvedValueOnce(dirty)
    .mockResolvedValueOnce({ ...cleanup, repositories: [
      { ...dirty.repositories[0]!, untrackedToDelete: ["incoming.txt"] },
      { root: "/second", branch: "trunk", changes: [], untrackedToDelete: ["another.txt"] },
    ] })
    .mockResolvedValueOnce({ ...ready, context: "directory", baseRevisions: undefined })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  await page().get("[data-prepare-confirm]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenCalledTimes(2)
  const dialog = page().get('[role="dialog"]')
  expect(dialog.findAll("h3").map(heading => heading.text())).toEqual([
    "Untracked files to delete", "Tracked changes to discard", "Untracked files to delete",
  ])
  expect(dialog.findAll("li").map(item => item.text())).toEqual(["incoming.txt", "src/app.ts", "README.md", "another.txt"])
  expect(dialog.text()).toContain("/second → trunk")
  await dialog.get("[data-prepare-confirm]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenNthCalledWith(3, "1", "directory", "observed-conflicts")
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Ready")
})

test("discard confirmation sends the exact observed token and accepts refreshed changes for another confirmation", async () => {
  const prepare = setup("directory").mockResolvedValueOnce(dirty)
    .mockResolvedValueOnce({ ...dirty, confirmationToken: "new-changes", repositories: [{ root: "/repo", branch: "main", changes: ["new-edit.ts"] }] })
    .mockResolvedValueOnce({ ...ready, context: "directory", baseRevisions: undefined })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  await page().get("[data-prepare-confirm]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenNthCalledWith(2, "1", "directory", "observed-changes")
  expect(page().get('[role="dialog"]').text()).toContain("new-edit.ts")
  await page().get("[data-prepare-confirm]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenNthCalledWith(3, "1", "directory", "new-changes")
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Ready")
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)?.[0]).toBeUndefined()
})

test("a failed fetch is visible and does not leave the action blocked", async () => {
  setup().mockRejectedValue(new Error("Remote is unavailable"))
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe("Remote is unavailable")
  expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeUndefined()
})

test("an expired preparation request does not blame a remote or ask for credentials", async () => {
  setup().mockResolvedValueOnce({ status: "preparation_timeout" })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  expect(page().get('[role="alert"]').text()).toBe(i18n.global.t("composer.prepare.timeout"))
  expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeUndefined()
})

test("a default branch lookup timeout shows localized recovery steps and leaves no pinned revisions", async () => {
  const locale = i18n.global.locale.value
  try {
    i18n.global.locale.value = "zh-cmn-Hans-CN"
    setup().mockResolvedValueOnce(ready)
      .mockResolvedValueOnce({ status: "remote_timeout", operation: "ls-remote", remote: "upstream", root: "/repo" })
    await wrapper.get("[data-prepare-session]").trigger("click")
    await flushPromises()
    expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([ready.baseRevisions])
    await wrapper.get("[data-prepare-session]").trigger("click")
    await flushPromises()
    const alert = page().get('[role="alert"]').text()
    expect(alert).toContain("查询远程仓库 upstream 的默认分支时超时。")
    expect(alert).toContain("工作区所在机器的网络连接")
    expect(alert).toContain("Git 或 SSH")
    expect(alert).toContain("/repo")
    expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("准备开始")
    expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([undefined])
  } finally { i18n.global.locale.value = locale }
})

test("retrying after a fetch timeout never reuses a discard confirmation", async () => {
  const prepare = setup("directory").mockResolvedValueOnce(dirty)
    .mockResolvedValueOnce({ status: "remote_timeout", operation: "fetch", remote: "origin", root: "/repo" })
    .mockResolvedValueOnce(dirty)
  const button = wrapper.get("[data-prepare-session]")
  await button.trigger("click")
  await flushPromises()
  await page().get("[data-prepare-confirm]").trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenNthCalledWith(2, "1", "directory", "observed-changes")
  expect(page().get('[role="alert"]').text()).toContain("Git timed out fetching the latest code from origin.")
  expect(button.attributes("disabled")).toBeUndefined()
  await page().get('[role="dialog"] button').trigger("click")
  await flushPromises()
  await button.trigger("click")
  await flushPromises()
  expect(prepare).toHaveBeenNthCalledWith(3, "1", "directory")
  expect(page().get('[role="dialog"]').text()).toContain("src/app.ts")
})

test("late responses cannot prepare another machine with the same workspace ID", async () => {
  const pending = deferred<GitPreparationSnapshot>()
  setup().mockReturnValue(pending.promise)
  await wrapper.get("[data-prepare-session]").trigger("click")
  await wrapper.setProps({ location: { ...location, machine: { ...location.machine, id: "second-machine" } } })
  pending.resolve(ready)
  await flushPromises()
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Prepare")
  expect((wrapper.emitted("update:baseRevisions") ?? []).every(args => args[0] === undefined)).toBe(true)
  await wrapper.setProps({ location: { ...location, machine: { ...location.machine, online: false } } })
  expect(wrapper.get("[data-prepare-session]").attributes("disabled")).toBeDefined()
})

test("changing workspace directories invalidates prepared revisions and refreshes branch choices", async () => {
  pinia = createPinia()
  const agents = useAgentSessionsStore(pinia)
  const branches = vi.spyOn(agents, "gitBranches")
    .mockResolvedValueOnce({ workspaceId: "1", currentBranch: "feature", branches: ["feature", "main"] })
    .mockResolvedValueOnce({ workspaceId: "1", currentBranch: "release", branches: ["release"] })
  vi.spyOn(agents, "prepareGit").mockResolvedValue(ready)
  wrapper = mount(SessionComposer, { props: { location, showTarget: true, context: "worktree" }, attachTo: document.body,
    global: { plugins: [pinia, i18n, router], stubs: { AgentConfigurationSelector: true } } })
  await flushPromises()
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  await wrapper.setProps({ location: { ...location, workspace: { ...location.workspace, directories: [{ path: "/other-repo" }] } } })
  await flushPromises()
  expect(branches).toHaveBeenCalledTimes(2)
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([undefined])
  expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Prepare")
  expect(wrapper.get("[data-composer-branch]").text()).toBe("release")
})

test.each(["directory", "worktree"] as const)("delayed branch discovery preserves %s preparation", async context => {
  pinia = createPinia()
  const agents = useAgentSessionsStore(pinia)
  const pending = deferred<Awaited<ReturnType<typeof agents.gitBranches>>>()
  const branches = vi.spyOn(agents, "gitBranches").mockReturnValue(pending.promise)
  vi.spyOn(agents, "prepareGit").mockResolvedValue(context === "worktree" ? ready : dirty)
  wrapper = mount(SessionComposer, { props: { location, showTarget: true, context, modelValue: "Next task" }, attachTo: document.body,
    global: { plugins: [pinia, i18n, router], stubs: { AgentConfigurationSelector: true } } })
  await wrapper.get("[data-prepare-session]").trigger("click")
  await flushPromises()
  await wrapper.setProps({ location: structuredClone(location) })
  expect(branches).toHaveBeenCalledExactlyOnceWith("1")
  pending.resolve({ workspaceId: "1", currentBranch: "feature", branches: ["feature", "main"] })
  await flushPromises()
  if (context === "worktree") {
    expect(wrapper.get("[data-prepare-session]").attributes("aria-label")).toBe("Ready")
    expect(wrapper.get("[data-composer-branch]").text()).toBe("Latest main")
    expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([ready.baseRevisions])
  } else {
    expect(page().get('[role="dialog"]').text()).toContain("src/app.ts")
    expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
    await page().get("[data-prepare-cancel]").trigger("click")
  }
})

test("preparation blocks submitting and changing execution context until it completes", async () => {
  pinia = createPinia()
  const agents = useAgentSessionsStore(pinia)
  const pending = deferred<GitPreparationSnapshot>()
  vi.spyOn(agents, "prepareGit").mockReturnValue(pending.promise)
  vi.spyOn(agents, "gitBranches").mockResolvedValue({ workspaceId: "1", currentBranch: "feature", branches: ["feature", "main"] })
  wrapper = mount(SessionComposer, { props: { location, showTarget: true, context: "worktree", modelValue: "Next task" }, attachTo: document.body,
    global: { plugins: [pinia, i18n, router], stubs: { AgentConfigurationSelector: true } } })
  await flushPromises()
  await wrapper.get("[data-prepare-session]").trigger("click")
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  expect(wrapper.get('[aria-label="New worktree"]').attributes("disabled")).toBeDefined()
  expect(wrapper.get("[data-composer-branch]").attributes("disabled")).toBeDefined()
  await wrapper.get("textarea").trigger("keydown", { key: "Enter" })
  expect(wrapper.emitted("submit")).toBeUndefined()
  pending.resolve(ready)
  await flushPromises()
  expect(wrapper.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  expect(wrapper.get("[data-composer-branch]").text()).toBe("Latest main")
  await wrapper.get("[data-composer-branch]").trigger("click")
  await flushPromises()
  await page().findAll('[role="menuitemradio"]').find(item => item.text() === "feature")!.trigger("click")
  await flushPromises()
  expect(wrapper.get("[data-composer-branch]").text()).toBe("feature")
  expect(wrapper.emitted("update:baseRevisions")?.at(-1)).toEqual([undefined])
})
