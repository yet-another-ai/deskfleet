import { mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test } from "vitest"
import { nextTick } from "vue"
import { i18n } from "../../i18n/index.ts"
import UiSearchBar from "./UiSearchBar.vue"

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); wrapper = undefined; i18n.global.locale.value = "en-US" })

function render(overrides: Partial<InstanceType<typeof UiSearchBar>["$props"]> = {}) {
  i18n.global.locale.value = "en-US"
  return (wrapper = mount(UiSearchBar, {
    attachTo: document.body,
    props: {
      open: true, label: "Search session", placeholder: "Find in session…", query: "needle",
      caseSensitive: false, wholeWord: false, regex: false, matchCount: 3, activeIndex: 1, invalidRegex: false, capped: false,
      ...overrides,
    },
    global: { plugins: [i18n] },
  }))
}

test("displays match counts, invalid regex, capped counts, and toggles search modes", async () => {
  const view = render()
  expect(view.get("[role=status]").text()).toBe("2 of 3")
  await view.get("button[aria-label='Match case']").trigger("click")
  await view.get("button[aria-label='Match whole word']").trigger("click")
  await view.get("button[aria-label='Use regular expression']").trigger("click")
  expect(view.emitted("update:caseSensitive")).toEqual([[true]])
  expect(view.emitted("update:wholeWord")).toEqual([[true]])
  expect(view.emitted("update:regex")).toEqual([[true]])

  await view.setProps({ matchCount: 0, activeIndex: -1 })
  expect(view.get("[role=status]").text()).toBe("No matches")
  expect(view.get("button[aria-label='Next match']").attributes("disabled")).toBeDefined()

  await view.setProps({ invalidRegex: true })
  expect(view.get("[role=status]").text()).toBe("Invalid regular expression")
  expect(view.get("input").attributes("aria-invalid")).toBe("true")

  await view.setProps({ invalidRegex: false, matchCount: 10000, activeIndex: 0, capped: true })
  expect(view.get("[role=status]").text()).toBe("1 of 10000+")
})

test("handles Enter, Shift+Enter, F3, Escape, IME-safe Enter, and focus on open", async () => {
  const view = render({ open: false })
  expect(view.find("[role=search]").exists()).toBe(false)
  await view.setProps({ open: true })
  await nextTick(); await nextTick()
  const input = view.get("input")
  expect(document.activeElement).toBe(input.element)

  await input.trigger("keydown", { key: "Enter" })
  await input.trigger("keydown", { key: "Enter", shiftKey: true })
  await input.trigger("keydown", { key: "F3" })
  await input.trigger("keydown", { key: "F3", shiftKey: true })
  expect(view.emitted("next")).toHaveLength(2)
  expect(view.emitted("previous")).toHaveLength(2)

  await input.trigger("keydown", { key: "Enter", isComposing: true })
  await input.trigger("keydown", { key: "Enter", keyCode: 229 })
  expect(view.emitted("next")).toHaveLength(2)

  await input.trigger("keydown", { key: "Escape" })
  expect(view.emitted("close")).toHaveLength(1)
})
