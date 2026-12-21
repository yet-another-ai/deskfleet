import { mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { expect, test } from "vitest"
import { createUiShellContainer, pushScopedUiShell, uiShellInjectionKey } from "../../core/container.ts"
import { i18n } from "../../i18n/index.ts"
import { christmasUiPlugin } from "../../plugins/christmas/plugin.ts"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"

test("SessionWorkingIndicator renders plugin working indicators when the theme is active", async () => {
  const uiShell = createUiShellContainer({ plugins: [christmasUiPlugin] })
  await uiShell.start()
  const pop = pushScopedUiShell(uiShell)
  const provide = { [uiShellInjectionKey as symbol]: uiShell }
  try {
    const festive = mount(SessionWorkingIndicator, {
      props: { state: "working", theme: "christmas" },
      global: { plugins: [createPinia(), i18n], provide },
    })
    const snowflake = festive.get("svg[data-working-snowflake]")
    expect(snowflake.find("polygon.working-snowflake-core").exists()).toBe(true)
    expect(snowflake.findAll("path.working-snowflake-axis")).toHaveLength(6)
    expect(snowflake.findAll("path.working-snowflake-branch")).toHaveLength(12)
    festive.unmount()

    const regular = mount(SessionWorkingIndicator, {
      props: { state: "working", theme: "default" },
      global: { plugins: [createPinia(), i18n], provide },
    })
    expect(regular.find("svg[data-working-snowflake]").exists()).toBe(false)
    expect(regular.get("svg").classes()).toContain("animate-spin")
    regular.unmount()
  } finally {
    pop()
    await uiShell.dispose()
  }
})
