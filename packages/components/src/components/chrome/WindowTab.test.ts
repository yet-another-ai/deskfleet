import { mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test } from "vitest"
import WindowTab from "./WindowTab.vue"

let view: VueWrapper | undefined
afterEach(() => { view?.unmount(); view = undefined })

function render(active: boolean) {
  view = mount(WindowTab, {
    props: {
      tabId: "terminal:1",
      title: "zsh",
      tooltip: "zsh",
      closeLabel: "Close zsh",
      closable: true,
      active,
    },
  })
  return view.get("[data-window-tab-close]")
}

test("hover close stays interactive only on the active tab", () => {
  const activeClose = render(true)
  expect(activeClose.classes()).toEqual(expect.arrayContaining(["can-hover:op-0", "group-hover:pointer-events-auto"]))
  expect(activeClose.classes()).not.toContain("pointer-events-none")

  view!.unmount()
  const inactiveClose = render(false)
  expect(inactiveClose.classes()).toEqual(expect.arrayContaining(["pointer-events-none", "op-0"]))
  expect(inactiveClose.classes()).not.toContain("group-hover:pointer-events-auto")
})
