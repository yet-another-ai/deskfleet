import { mount } from "@vue/test-utils"
import { expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import ShareSessionPicker from "./ShareSessionPicker.vue"

const groups = [
  {
    machineId: "m1",
    machineName: "Studio",
    online: true,
    sessions: [
      { id: "s1", title: "Fix tests" },
      { id: "s2", title: "Review layout" },
    ],
  },
  {
    machineId: "m2",
    machineName: "Build server",
    online: true,
    sessions: [{ id: "s3", title: "Release packaging" }],
  },
]

test("filters sessions and keeps matching groups expanded while searching", async () => {
  const view = mount(ShareSessionPicker, { props: { groups }, global: { plugins: [i18n] } })
  expect(view.findAll("[data-share-session-id]").map(row => row.attributes("data-share-session-id"))).toEqual(["s1", "s2", "s3"])
  await view.get('input[type="search"]').setValue("release")
  expect(view.findAll("[data-share-session-id]").map(row => row.attributes("data-share-session-id"))).toEqual(["s3"])
  expect(view.text()).not.toContain("Fix tests")
  expect(view.findAll("[data-share-session-group]").map(row => row.attributes("data-share-session-group"))).toEqual(["m2"])
  await view.get('input[type="search"]').setValue("missing")
  expect(view.text()).toContain("No sessions match your search.")
})

test("collapses machine groups and emits the selected session", async () => {
  const view = mount(ShareSessionPicker, { props: { groups }, global: { plugins: [i18n] } })
  const group = view.get('[data-share-session-group="m1"]')
  expect(group.attributes("aria-expanded")).toBe("true")
  await group.trigger("click")
  expect(group.attributes("aria-expanded")).toBe("false")
  expect(view.get("#share-sessions-m1").attributes("style")).toContain("display: none")
  await view.get('[data-share-session-id="s3"]').trigger("click")
  expect(view.emitted("update:modelValue")).toEqual([["s3"]])
})
