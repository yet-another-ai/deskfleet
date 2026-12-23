import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import GitChangesToolbar from "./GitChangesToolbar.vue"

const wrappers: VueWrapper[] = []
const global = { plugins: [i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } }
afterEach(() => { for (const wrapper of wrappers.splice(0)) wrapper.unmount() })

function render(overrides: Partial<InstanceType<typeof GitChangesToolbar>["$props"]> = {}) {
  const view = mount(GitChangesToolbar, {
    attachTo: document.body,
    props: {
      summary: { files: 3, additions: 5, deletions: 2 },
      viewedCount: 1,
      expandedCount: 1,
      allExpanded: false,
      viewMode: "unified",
      wrap: false,
      hideViewed: false,
      ...overrides,
    },
    global,
  })
  wrappers.push(view)
  return view
}

test("shows change totals, viewed progress, and expand/collapse controls", async () => {
  const view = render()
  expect(view.get("[data-git-files-count]").text()).toBe("3 changed files")
  expect(view.get("[data-git-total-stats]").text()).toBe("+5−2")
  expect(view.get("[data-git-viewed-progress]").text()).toBe("1 / 3 viewed")
  expect(view.get("[role=progressbar]").attributes("aria-valuenow")).toBe("33")
  await view.get("[data-git-expand-all]").trigger("click")
  expect(view.emitted("expandAll")).toHaveLength(1)
  await view.get("[data-git-collapse-all]").trigger("click")
  expect(view.emitted("collapseAll")).toHaveLength(1)
  await view.setProps({ expandedCount: 0, allExpanded: true })
  expect(view.get("[data-git-expand-all]").attributes("aria-disabled")).toBe("true")
  expect(view.get("[data-git-collapse-all]").attributes("aria-disabled")).toBe("true")
})

test("changes diff view settings from the settings menu", async () => {
  const view = render()
  await view.get('button[aria-label="Diff settings"]').trigger("click")
  await flushPromises()
  const page = new DOMWrapper(document.body)
  await page.get('[data-git-view-mode="split"]').trigger("click")
  await flushPromises()
  expect(view.emitted("update:viewMode")).toEqual([["split"]])

  await view.get('button[aria-label="Diff settings"]').trigger("click")
  await flushPromises()
  await page.get("[data-git-toggle-wrap]").trigger("click")
  await flushPromises()
  expect(view.emitted("update:wrap")?.at(-1)).toEqual([true])
  expect(page.find("[data-git-toggle-ignore-whitespace]").exists()).toBe(true)
  await page.get("[data-git-toggle-ignore-whitespace]").trigger("click")
  await flushPromises()
  expect(view.emitted("update:ignoreWhitespace")?.at(-1)).toEqual([true])
  expect(page.find("[data-git-toggle-hide-viewed]").exists()).toBe(true)
  await page.get("[data-git-toggle-hide-viewed]").trigger("click")
  await flushPromises()
  expect(view.emitted("update:hideViewed")?.at(-1)).toEqual([true])
})

test("uses singular copy for one changed file", () => {
  const view = render({ summary: { files: 1, additions: 0, deletions: 0 }, viewedCount: 0, expandedCount: 0 })
  expect(view.get("[data-git-files-count]").text()).toBe("1 changed file")
  expect(view.get("[data-git-total-stats]").text()).toBe("")
  expect(view.get("[data-git-viewed-progress]").text()).toBe("0 / 1 viewed")
})

test("shows the pending review count and sends or disables the review action", async () => {
  const view = render()
  const idle = view.get("[data-git-submit-review]")
  expect(idle.text()).toContain("Send review (0)")
  expect(idle.attributes("aria-disabled")).toBe("true")
  await idle.trigger("click")
  expect(view.emitted("submitReview")).toBeUndefined()

  await view.setProps({ pendingReviewCount: 2 })
  const ready = view.get("[data-git-submit-review]")
  expect(ready.text()).toContain("Send review (2)")
  expect(ready.attributes("aria-label")).toBe("Send 2 review comments to the Agent")
  expect(ready.attributes("aria-disabled")).toBeUndefined()
  await ready.trigger("click")
  expect(view.emitted("submitReview")).toHaveLength(1)

  await view.setProps({ pendingReviewCount: 2, reviewSubmitting: true })
  const busy = view.get("[data-git-submit-review]")
  expect(busy.attributes("aria-busy")).toBe("true")
  expect(busy.attributes("aria-disabled")).toBe("true")
  await view.setProps({ pendingReviewCount: 2, reviewSubmitting: false, disabled: true })
  expect(view.get("[data-git-submit-review]").attributes("aria-disabled")).toBe("true")
})
