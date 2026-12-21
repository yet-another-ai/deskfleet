import { mount } from "@vue/test-utils"
import { expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import ShareSessionPicker from "./ShareSessionPicker.vue"

const groups = [
  { machineId: "m1", machineName: "Studio", online: true, sessions: [{ id: "1", title: "Fix tests" }, { id: "2", title: "Review layout" }] },
  { machineId: "m2", machineName: "Build server", online: true, sessions: [{ id: "1", title: "Release packaging" }] },
]

test("filters sessions, keys identical session IDs by machine, and collapses groups", async () => {
  const view = mount(ShareSessionPicker, {
    props: { groups, modelValue: { machineId: "m2", sessionId: "1" } },
    global: { plugins: [i18n] },
  })
  const m1s1 = view.get('[data-share-session-machine-id="m1"][data-share-session-id="1"]')
  const m2s1 = view.get('[data-share-session-machine-id="m2"][data-share-session-id="1"]')
  expect(m1s1.attributes("aria-pressed")).toBe("false")
  expect(m2s1.attributes("aria-pressed")).toBe("true")

  const group = view.get('[data-share-session-group="m1"]')
  await group.trigger("click")
  expect(group.attributes("aria-expanded")).toBe("false")
  expect(view.get("#share-sessions-m1").attributes("style")).toContain("display: none")

  await view.get('input[type="search"]').setValue("release")
  expect(view.findAll("[data-share-session-id]").map(r => r.attributes("data-share-session-machine-id"))).toEqual(["m2"])
  await m2s1.trigger("click")
  expect(view.emitted("update:modelValue")).toEqual([[{ machineId: "m2", sessionId: "1" }]])

  await view.get('input[type="search"]').setValue("missing")
  expect(view.text()).toContain("No sessions match your search.")
})
