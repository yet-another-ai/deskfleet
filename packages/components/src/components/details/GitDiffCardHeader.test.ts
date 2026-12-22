import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { GitFileChange } from "@deskfleet/protocol/git"
import { i18n } from "../../i18n/index.ts"
import GitDiffCardHeader from "./GitDiffCardHeader.vue"

const change = (overrides: Partial<GitFileChange> = {}): GitFileChange => ({
  path: "src/new-name.ts",
  previousPath: "src/old-name.ts",
  kind: "staged",
  status: "renamed",
  additions: 3,
  deletions: 1,
  ...overrides,
})
const wrappers: VueWrapper[] = []
const global = { plugins: [i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } }
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount(); vi.restoreAllMocks() })

function render(overrides: Partial<InstanceType<typeof GitDiffCardHeader>["$props"]> = {}) {
  const view = mount(GitDiffCardHeader, {
    attachTo: document.body,
    props: { change: change(), repositoryId: "repo", expanded: false, viewed: false, ...overrides },
    global,
  })
  wrappers.push(view)
  return view
}

test("shows rename paths, five diffstat blocks, and single-focus review actions", async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  const view = render()
  const header = view.get("[data-git-diff-header]")
  expect(header.classes()).not.toContain("border-b")
  expect(view.text()).toContain("src/old-name.ts")
  expect(view.text()).toContain("→")
  expect(view.text()).toContain("src/new-name.ts")
  const blocks = view.findAll("[data-git-diffstat] > span")
  expect(blocks).toHaveLength(5)
  expect(blocks.filter(block => block.classes().includes("bg-ui-success"))).toHaveLength(4)
  expect(blocks.filter(block => block.classes().includes("bg-ui-danger"))).toHaveLength(1)
  expect(view.get("[data-git-viewed-control]").findAll("button")).toHaveLength(1)
  expect(view.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("false")

  await view.get("[data-git-path]").trigger("click")
  expect(view.emitted("toggle")).toHaveLength(1)
  await view.get("[data-git-action='copy-path']").trigger("click")
  expect(writeText).toHaveBeenCalledWith("src/new-name.ts")
  await view.get("[data-git-action='view-file']").trigger("click")
  expect(view.emitted("view")).toHaveLength(1)
  await view.get("[data-git-viewed-checkbox]").trigger("click")
  expect(view.emitted("update:viewed")?.at(-1)).toEqual([true])
  await flushPromises()
})

test("adds the header divider only when expanded or showing a collapse prompt", () => {
  expect(render().get("[data-git-diff-header]").classes()).not.toContain("border-b")
  expect(render({ expanded: true }).get("[data-git-diff-header]").classes()).toContain("border-b")
  expect(render({ prompt: "large" }).get("[data-git-diff-header]").classes()).toContain("border-b")
})

test("disables View file when the file cannot be opened", async () => {
  const view = render({ canView: false })
  const button = view.get("[data-git-action='view-file']")
  expect(button.attributes("aria-disabled")).toBe("true")
  await button.trigger("click")
  expect(view.emitted("view")).toBeUndefined()
})

test("shows viewed state and neutral diffstat when counts are unavailable", () => {
  const view = render({ change: change({ previousPath: undefined, status: "modified", additions: null, deletions: null }), viewed: true })
  expect(view.text()).not.toContain("→")
  expect(view.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("true")
  expect(view.findAll("[data-git-diffstat] > span").every(block => block.classes().includes("bg-ui-border-strong"))).toBe(true)
})
