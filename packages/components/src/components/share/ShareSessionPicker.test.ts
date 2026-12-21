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
      { id: "1", title: "Fix tests" },
      { id: "2", title: "Review layout" },
    ],
  },
  {
    machineId: "m2",
    machineName: "Build server",
    online: true,
    sessions: [{ id: "1", title: "Release packaging" }],
  },
]

test("filters sessions and keeps matching groups expanded while searching", async () => {
  const view = mount(ShareSessionPicker, { props: { groups }, global: { plugins: [i18n] } })
  expect(view.findAll("[data-share-session-id]").map(row => `${row.attributes("data-share-session-machine-id")}:${row.attributes("data-share-session-id")}`))
    .toEqual(["m1:1", "m1:2", "m2:1"])
  await view.get('input[type="search"]').setValue("release")
  expect(view.findAll("[data-share-session-id]").map(row => row.attributes("data-share-session-machine-id"))).toEqual(["m2"])
  expect(view.text()).not.toContain("Fix tests")
  await view.get('input[type="search"]').setValue("missing")
  expect(view.text()).toContain("No sessions match your search.")
})

test("distinguishes identical session IDs across different machines and collapses groups", async () => {
  const view = mount(ShareSessionPicker, {
    props: { groups, modelValue: { machineId: "m2", sessionId: "1" } },
    global: { plugins: [i18n] },
  })
  const m1Session1 = view.get('[data-share-session-machine-id="m1"][data-share-session-id="1"]')
  const m2Session1 = view.get('[data-share-session-machine-id="m2"][data-share-session-id="1"]')
  expect(m1Session1.attributes("aria-pressed")).toBe("false")
  expect(m2Session1.attributes("aria-pressed")).toBe("true")

  const group = view.get('[data-share-session-group="m1"]')
  expect(group.attributes("aria-expanded")).toBe("true")
  await group.trigger("click")
  expect(group.attributes("aria-expanded")).toBe("false")
  expect(view.get("#share-sessions-m1").attributes("style")).toContain("display: none")

  await m2Session1.trigger("click")
  expect(view.emitted("update:modelValue")).toEqual([[{ machineId: "m2", sessionId: "1" }]])
})
