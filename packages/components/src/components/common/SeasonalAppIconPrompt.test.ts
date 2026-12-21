import type { AppIconApi } from "@deskfleet/client/app-icon"
import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import SeasonalAppIconPrompt, { SEASONAL_APP_ICON_PROMPT_STORAGE_KEY } from "./SeasonalAppIconPrompt.vue"

afterEach(() => {
  localStorage.removeItem(SEASONAL_APP_ICON_PROMPT_STORAGE_KEY)
  document.body.innerHTML = ""
})

test("prompts during Christmas and applies the Christmas icon when confirmed", async () => {
  const api: AppIconApi = {
    get: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: false }),
    set: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: false }),
  }
  const wrapper = mount(SeasonalAppIconPrompt, {
    attachTo: document.body,
    props: { api, now: () => new Date(2026, 11, 21, 12, 0, 0) },
    global: { plugins: [i18n] },
  })
  await flushPromises()

  const dialog = document.body.querySelector("[data-seasonal-app-icon-dialog]")
  expect(dialog).not.toBeNull()
  const confirm = document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-confirm]")
  expect(confirm).not.toBeNull()
  confirm!.click()
  await flushPromises()

  expect(api.set).toHaveBeenCalledWith("christmas")
  expect(JSON.parse(localStorage.getItem(SEASONAL_APP_ICON_PROMPT_STORAGE_KEY) ?? "[]")).toContain("2026:christmas")
  wrapper.unmount()
})

test("remembers dismissal for the current season and offers restore after December 26", async () => {
  const api: AppIconApi = {
    get: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: true }),
    set: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: true }),
  }
  const first = mount(SeasonalAppIconPrompt, {
    attachTo: document.body,
    props: { api, now: () => new Date(2026, 11, 24, 12, 0, 0) },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-dismiss]")!.click()
  await flushPromises()
  first.unmount()

  expect(api.set).not.toHaveBeenCalled()

  // Mounting again during the same Christmas season does not prompt again.
  const second = mount(SeasonalAppIconPrompt, {
    attachTo: document.body,
    props: { api, now: () => new Date(2026, 11, 25, 12, 0, 0) },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).toBeNull()
  second.unmount()

  // After December 26, if the Christmas icon is still active, it offers to restore the classic icon.
  const restoreApi: AppIconApi = {
    get: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: false }),
    set: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: false }),
  }
  const restore = mount(SeasonalAppIconPrompt, {
    attachTo: document.body,
    props: { api: restoreApi, now: () => new Date(2026, 11, 27, 9, 0, 0) },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).not.toBeNull()
  document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-confirm]")!.click()
  await flushPromises()
  expect(restoreApi.set).toHaveBeenCalledWith("default")
  restore.unmount()
})
