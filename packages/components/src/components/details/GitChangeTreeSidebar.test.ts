import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test } from "vitest"
import type { GitFileChange } from "@deskfleet/protocol/git"
import { i18n } from "../../i18n/index.ts"
import GitChangeTreeSidebar from "./GitChangeTreeSidebar.vue"
import { gitDiffCardKey } from "./git-diff-card.ts"

const change = (path: string, kind: GitFileChange["kind"] = "unstaged"): GitFileChange => ({
  path,
  kind,
  status: "modified",
  additions: 2,
  deletions: 1,
})
const main = change("apps/daemon/src/main.ts")
const util = change("apps/daemon/src/util.ts")
const added = change("packages/components/Button.vue", "staged")
const repositories = [{
  id: "repo",
  root: "/code/repo",
  branch: "main",
  head: "abcdef123456",
  baseBranch: "origin/main",
  groups: [
    { kind: "staged" as const, changes: [added] },
    { kind: "unstaged" as const, changes: [main, util] },
  ],
}]
const wrappers: VueWrapper[] = []
const global = { plugins: [i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } }
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount() })

function render(props: Partial<InstanceType<typeof GitChangeTreeSidebar>["$props"]> = {}) {
  const view = mount(GitChangeTreeSidebar, {
    attachTo: document.body,
    props: {
      repositories,
      plainDirectories: [],
      activeKey: null,
      viewedKeys: {},
      commentCounts: {},
      disabled: false,
      ...props,
    },
    global,
  })
  wrappers.push(view)
  return view
}

test("renders compressed directories with folder icons, viewed checkmarks, and comment counts", () => {
  const mainKey = gitDiffCardKey("repo", main.path, main.kind)
  const view = render({
    activeKey: mainKey,
    viewedKeys: { [mainKey]: true },
    commentCounts: { [mainKey]: 2 },
  })
  const directory = view.get('[data-git-directory="apps/daemon/src"]')
  expect(directory.text()).toBe("apps/daemon/src")
  expect(directory.findAll("svg")).toHaveLength(2)
  const mainRow = view.get('button[data-git-path="apps/daemon/src/main.ts"]')
  expect(mainRow.attributes("aria-current")).toBe("true")
  expect(mainRow.get("[data-git-viewed]").attributes("title")).toBe("Viewed")
  expect(mainRow.get("[data-git-comment-count]").text()).toBe("2")
  const utilRow = view.get('button[data-git-path="apps/daemon/src/util.ts"]')
  expect(utilRow.attributes("aria-current")).toBeUndefined()
  expect(utilRow.find("[data-git-viewed]").exists()).toBe(false)
  expect(utilRow.find("[data-git-comment-count]").exists()).toBe(false)
  expect(view.get('[data-kind="unstaged"] [data-git-group-count]').text()).toBe("2")
})

test("filters files with UiSearchBar, handles invalid regex, and navigates matches", async () => {
  const view = render()
  const input = view.get('input[aria-label="Filter files"]')
  await input.setValue("util")
  expect(view.find('[data-git-path="apps/daemon/src/util.ts"]').exists()).toBe(true)
  expect(view.find('[data-git-path="apps/daemon/src/main.ts"]').exists()).toBe(false)
  expect(view.find('[data-kind="staged"]').exists()).toBe(false)
  expect(view.get("[role=status]").text()).toBe("1 of 1")

  await input.setValue("main")
  await input.trigger("keydown", { key: "Enter" })
  expect(view.emitted("select")?.at(-1)).toEqual(["repo", expect.objectContaining({ path: "apps/daemon/src/main.ts", kind: "unstaged" })])

  await view.get('button[aria-label="Use regular expression"]').trigger("click")
  await input.setValue("[")
  expect(view.get("[role=status]").text()).toBe("Invalid regular expression")
  expect(view.find("[data-git-tree-empty]").exists()).toBe(false)
  expect(view.find('[data-git-path="apps/daemon/src/main.ts"]').exists()).toBe(true)

  await view.get('button[aria-label="Use regular expression"]').trigger("click")
  await input.setValue("missing")
  expect(view.get("[data-git-tree-empty]").text()).toBe("No matching files")
  expect(view.find('[data-git-path="apps/daemon/src/main.ts"]').exists()).toBe(false)
})

test("collapses directories, selects files, and toggles viewed from the context menu", async () => {
  const view = render()
  const directory = view.get('[data-git-directory="apps/daemon/src"]')
  expect(directory.attributes("aria-expanded")).toBe("true")
  await directory.trigger("click")
  expect(directory.attributes("aria-expanded")).toBe("false")
  expect(view.find('[data-git-path="apps/daemon/src/main.ts"]').exists()).toBe(false)
  await directory.trigger("click")
  await view.get('button[data-git-path="apps/daemon/src/main.ts"]').trigger("click")
  expect(view.emitted("select")?.at(-1)).toEqual(["repo", expect.objectContaining({ path: "apps/daemon/src/main.ts" })])

  const row = view.get('button[data-git-path="apps/daemon/src/util.ts"]').element
  row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  const menuItem = document.body.querySelector<HTMLElement>('[role="menuitem"][data-git-file-action="toggle-viewed"]')
  expect(menuItem?.textContent).toContain("Mark as viewed")
  menuItem?.click()
  await flushPromises()
  expect(view.emitted("toggleViewed")?.at(-1)).toEqual(["repo", expect.objectContaining({ path: "apps/daemon/src/util.ts" })])
})


test("distinguishes all-viewed empty repositories from genuinely clean ones", () => {
  const empty = [{ ...repositories[0]!, groups: [] }]
  const hidden = render({ repositories: empty, allViewedRepositories: { repo: true } })
  expect(hidden.text()).toContain("All changes viewed and hidden")
  expect(hidden.text()).not.toContain("No changes")
  const clean = render({ repositories: empty })
  expect(clean.text()).toContain("No changes")
})
