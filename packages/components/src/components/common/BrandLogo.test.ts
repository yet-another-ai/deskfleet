import { mount } from "@vue/test-utils"
import { createPinia } from "pinia"
import { expect, test } from "vitest"
import { createUiShellContainer, pushScopedUiShell, uiShellInjectionKey } from "../../core/container.ts"
import { christmasUiPlugin } from "../../plugins/christmas/plugin.ts"
import BrandLogo from "./BrandLogo.vue"

test("BrandLogo resolves default and plugin-contributed theme artwork", async () => {
  const uiShell = createUiShellContainer({ plugins: [christmasUiPlugin] })
  await uiShell.start()
  const pop = pushScopedUiShell(uiShell)
  const provide = { [uiShellInjectionKey as symbol]: uiShell }
  try {
    const regular = mount(BrandLogo, {
      props: { theme: "default" },
      global: { plugins: [createPinia()], provide },
    })
    expect(regular.get("img").attributes("src")).toContain("deskfleet.svg")
    expect(regular.get("img").attributes("data-theme-id")).toBeUndefined()
    regular.unmount()

    const festive = mount(BrandLogo, {
      props: { theme: "christmas" },
      global: { plugins: [createPinia()], provide },
    })
    expect(festive.get("img").attributes("src")).toContain("deskfleet-christmas.svg")
    expect(festive.get("img").attributes("data-theme-id")).toBe("christmas")
    festive.unmount()
  } finally {
    pop()
    await uiShell.dispose()
  }
})
