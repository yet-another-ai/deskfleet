import type { AppIconApi } from "@deskfleet/client/app-icon"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { createUiShellContainer, pushScopedUiShell, uiShellInjectionKey } from "../../core/container.ts"
import { i18n } from "../../i18n/index.ts"
import { christmasUiPlugin } from "../../plugins/christmas/plugin.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import SeasonalAppIconPrompt, { SEASONAL_APP_ICON_PROMPT_STORAGE_KEY } from "./SeasonalAppIconPrompt.vue"

afterEach(() => {
  localStorage.removeItem(SEASONAL_APP_ICON_PROMPT_STORAGE_KEY)
  localStorage.removeItem("deskfleet.appearance")
  document.body.innerHTML = ""
})

async function withChristmasUiShell<T>(run: (provide: Record<PropertyKey, unknown>) => Promise<T>): Promise<T> {
  const uiShell = createUiShellContainer({ plugins: [christmasUiPlugin] })
  await uiShell.start()
  const pop = pushScopedUiShell(uiShell)
  try {
    return await run({ [uiShellInjectionKey as symbol]: uiShell })
  } finally {
    pop()
    await uiShell.dispose()
  }
}

test("prompts during Christmas in auto mode and applies the Christmas icon when confirmed", async () => {
  await withChristmasUiShell(async provide => {
    const api: AppIconApi = {
      get: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: false }),
      set: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: false }),
    }
    const wrapper = mount(SeasonalAppIconPrompt, {
      attachTo: document.body,
      props: { api, now: () => new Date(2026, 11, 21, 12, 0, 0) },
      global: { plugins: [createPinia(), i18n], provide },
    })
    await flushPromises()

    expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).not.toBeNull()
    document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-confirm]")!.click()
    await flushPromises()

    expect(api.set).toHaveBeenCalledWith("christmas")
    expect(JSON.parse(localStorage.getItem(SEASONAL_APP_ICON_PROMPT_STORAGE_KEY) ?? "[]")).toContain("2026:christmas")
    wrapper.unmount()
  })
})

test("remembers auto-mode dismissal, supports manual theme selection, and offers restore after December 26", async () => {
  await withChristmasUiShell(async provide => {
    const api: AppIconApi = {
      get: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: true }),
      set: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: true }),
    }
    const first = mount(SeasonalAppIconPrompt, {
      attachTo: document.body,
      props: { api, now: () => new Date(2026, 11, 24, 12, 0, 0) },
      global: { plugins: [createPinia(), i18n], provide },
    })
    await flushPromises()
    document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-dismiss]")!.click()
    await flushPromises()
    first.unmount()

    expect(api.set).not.toHaveBeenCalled()

    // Mounting again during the same Christmas season in auto mode does not nag.
    const pinia = createPinia()
    const second = mount(SeasonalAppIconPrompt, {
      attachTo: document.body,
      props: { api, now: () => new Date(2026, 11, 25, 12, 0, 0) },
      global: { plugins: [pinia, i18n], provide },
    })
    await flushPromises()
    expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).toBeNull()

    // Explicitly switching interfaceTheme to "christmas" prompts immediately even after auto dismissal.
    const appearance = useAppearanceStore(pinia)
    await appearance.set({ interfaceTheme: "christmas" })
    await flushPromises()
    expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).not.toBeNull()
    second.unmount()

    // After December 26 in auto mode, if the Christmas icon is still active, it offers to restore the classic icon.
    localStorage.removeItem("deskfleet.appearance")
    const restoreApi: AppIconApi = {
      get: vi.fn().mockResolvedValue({ supported: true, current: "christmas", mayRestart: false }),
      set: vi.fn().mockResolvedValue({ supported: true, current: "default", mayRestart: false }),
    }
    const restore = mount(SeasonalAppIconPrompt, {
      attachTo: document.body,
      props: { api: restoreApi, now: () => new Date(2026, 11, 27, 9, 0, 0) },
      global: { plugins: [createPinia(), i18n], provide },
    })
    await flushPromises()
    expect(document.body.querySelector("[data-seasonal-app-icon-dialog]")).not.toBeNull()
    document.body.querySelector<HTMLButtonElement>("[data-seasonal-icon-confirm]")!.click()
    await flushPromises()
    expect(restoreApi.set).toHaveBeenCalledWith("default")
    restore.unmount()
  })
})
