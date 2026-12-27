import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { deferred } from "../../test/desktop-media.ts"
import RenameSessionDialog from "./RenameSessionDialog.vue"

let wrapper: VueWrapper | undefined
afterEach(async () => { wrapper?.unmount(); wrapper = undefined; await flushPromises() })
const content = () => new DOMWrapper(document.querySelector<HTMLElement>('[role="dialog"]')!)

test("rename selects the current title, rejects blank names, and submits a trimmed title", async () => {
  const confirm = vi.fn().mockResolvedValue(undefined)
  wrapper = mount(RenameSessionDialog, {
    attachTo: document.body,
    props: { sessionId: "30", title: "Investigate failing checks", confirm },
    global: { plugins: [i18n, createPinia()] },
  })
  await flushPromises()
  const dialog = content()
  const input = dialog.get("input")
  await vi.waitFor(() => expect(document.activeElement).toBe(input.element))
  expect(input.element.value).toBe("Investigate failing checks")
  expect(input.element.selectionStart).toBe(0)
  expect(input.element.selectionEnd).toBe(input.element.value.length)
  expect(dialog.get("label").attributes("for")).toBe(input.attributes("id"))
  expect(input.attributes("maxlength")).toBe("200")
  await input.setValue("   ")
  expect(dialog.get('[type="submit"]').attributes("disabled")).toBeDefined()
  await dialog.get("form").trigger("submit")
  expect(confirm).not.toHaveBeenCalled()
  await input.setValue("x".repeat(201))
  await dialog.get("form").trigger("submit")
  expect(confirm).not.toHaveBeenCalled()
  await input.setValue("  Investigate payment errors  ")
  await dialog.get("form").trigger("submit"); await flushPromises()
  expect(confirm).toHaveBeenCalledExactlyOnceWith("Investigate payment errors")
  await vi.waitFor(() => expect(wrapper!.emitted("close")).toEqual([[]]))
})

test("rename retains the edited title after a failure and allows correcting and retrying it", async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error("Connection lost")).mockResolvedValue(undefined)
  const state = createPinia()
  const render = () => mount(RenameSessionDialog, {
    attachTo: document.body,
    props: { sessionId: "30", title: "Original title", confirm },
    global: { plugins: [i18n, state] },
  })
  wrapper = render()
  await flushPromises()
  await content().get("input").setValue("First edit")
  await content().get("form").trigger("submit"); await flushPromises()
  expect(wrapper.emitted("close")).toHaveLength(1)
  wrapper.unmount()
  wrapper = render()
  await flushPromises()
  const dialog = content()
  expect(dialog.get('[role="alert"]').text()).toBe("Connection lost")
  expect(dialog.get("input").element.value).toBe("First edit")
  expect(dialog.get("input").attributes("aria-describedby")).toBe(dialog.get('[role="alert"]').attributes("id"))
  await dialog.get("input").setValue("Corrected title")
  await dialog.get("form").trigger("submit"); await flushPromises()
  expect(confirm.mock.calls).toEqual([["First edit"], ["Corrected title"]])
  await vi.waitFor(() => expect(wrapper!.emitted("close")).toEqual([[]]))
})

test("offline rename is blocked and a pending rename closes immediately without submitting twice", async () => {
  const result = deferred<void>()
  const confirm = vi.fn(() => result.promise)
  wrapper = mount(RenameSessionDialog, {
    attachTo: document.body,
    props: { sessionId: "30", title: "Original title", disabled: true, confirm },
    global: { plugins: [i18n, createPinia()] },
  })
  await flushPromises()
  const dialog = content()
  await dialog.get("form").trigger("submit")
  expect(confirm).not.toHaveBeenCalled()
  await wrapper.setProps({ disabled: false })
  const form = dialog.get("form")
  await Promise.all([form.trigger("submit"), form.trigger("submit")])
  expect(confirm).toHaveBeenCalledOnce()
  await vi.waitFor(() => expect(wrapper!.emitted("close")).toEqual([[]]))
  result.resolve(); await flushPromises()
  await vi.waitFor(() => expect(wrapper!.emitted("close")).toEqual([[]]))
})

test("Escape cancels renaming without changing the session", async () => {
  const confirm = vi.fn()
  wrapper = mount(RenameSessionDialog, {
    attachTo: document.body,
    props: { sessionId: "30", title: "Original title", confirm },
    global: { plugins: [i18n, createPinia()] },
  })
  await flushPromises()
  const dialog = content()
  await dialog.get("input").setValue("Discarded title")
  await dialog.trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(confirm).not.toHaveBeenCalled()
  await vi.waitFor(() => expect(wrapper!.emitted("close")).toEqual([[]]))
})
