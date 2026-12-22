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

test("shows rename paths, five diffstat blocks, sticky header, and toggles actions", async () => {
  const writeText = vi.fn(async () => {})
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  const view = render()
  const header = view.get("[data-git-diff-header]")
  expect(header.classes()).toContain("sticky")
  expect(header.classes()).toContain("top-0")
  expect(view.text()).toContain("src/old-name.ts")
  expect(view.text()).toContain("→")
  expect(view.text()).toContain("src/new-name.ts")
  const blocks = view.findAll("[data-git-diffstat] > span")
  expect(blocks).toHaveLength(5)
  expect(blocks.filter(block => block.classes().includes("bg-ui-success"))).toHaveLength(4)
  expect(blocks.filter(block => block.classes().includes("bg-ui-danger"))).toHaveLength(1)
  expect(view.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("false")

  await view.get("[data-git-path]").trigger("click")
  expect(view.emitted("toggle")).toHaveLength(1)
  await view.get("[data-git-action='copy-path']").trigger("click")
  expect(writeText).toHaveBeenCalledWith("src/new-name.ts")
  await view.get("[data-git-action='view-file']").trigger("click")
  expect(view.emitted("view")).toHaveLength(1)
  await view.get("[data-git-viewed-checkbox]").trigger("click")
  expect(view.emitted("update:viewed")?.at(-1)).toEqual([true])
  await view.findAll("[data-git-viewed-control] button")[1]!.trigger("click")
  expect(view.emitted("update:viewed")?.at(-1)).toEqual([true])
  await flushPromises()
})

test("shows viewed state and neutral diffstat when counts are unavailable", () => {
  const view = render({ change: change({ previousPath: undefined, status: "modified", additions: null, deletions: null }), viewed: true })
  expect(view.text()).not.toContain("→")
  expect(view.get("[data-git-viewed-checkbox]").attributes("aria-checked")).toBe("true")
  expect(view.findAll("[data-git-diffstat] > span").every(block => block.classes().includes("bg-ui-border-strong"))).toBe(true)
})
