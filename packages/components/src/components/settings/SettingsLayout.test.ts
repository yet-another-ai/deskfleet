import { client as platformClient } from "@deskfleet/client/platform"
import { Palette, SlidersHorizontal } from "@lucide/vue"
import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { createRouter, createWebHashHistory, RouterView } from "vue-router"
import { i18n } from "../../i18n/index.ts"
import SettingsLayout, { type SettingsSectionItem } from "./SettingsLayout.vue"

let view: ReturnType<typeof mount> | undefined
afterEach(() => { view?.unmount(); view = undefined; document.body.replaceChildren(); vi.restoreAllMocks() })

test("Escape leaves settings unless a dialog is open or the key was already handled", () => {
  view = mount(SettingsLayout, { global: { plugins: [i18n] }, slots: { default: "<p>Section</p>" } })
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  expect(view.emitted("back")).toHaveLength(1)

  const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true })
  handled.preventDefault()
  window.dispatchEvent(handled)
  expect(view.emitted("back")).toHaveLength(1)

  const dialog = document.createElement("dialog")
  document.body.append(dialog)
  dialog.showModal()
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  expect(view.emitted("back")).toHaveLength(1)
  dialog.close()

  window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }))
  expect(view.emitted("back")).toHaveLength(1)
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
  expect(view.emitted("back")).toHaveLength(2)
})

test("narrow viewports render grouped index cards and step back from detail sections before leaving", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(q => Object.assign(new EventTarget(), { matches: q.includes("max-width"), media: q }) as MediaQueryList)
  const haptic = vi.fn(), previousHaptic = platformClient.haptic
  platformClient.haptic = haptic
  try {
    const sections: SettingsSectionItem[] = [
      { to: { name: "settings-preferences" }, icon: SlidersHorizontal, label: "Preferences", group: "a" },
      { to: { name: "settings-appearance" }, icon: Palette, label: "Appearance", value: "Dark", group: "b" },
    ]
    const onBack = vi.fn()
    const Shell = {
      components: { SettingsLayout, RouterView },
      setup: () => ({ sections, onBack }),
      template: `<SettingsLayout title="Settings" :sections="sections" :index="$route.name === 'settings'" :index-route="{ name: 'settings' }" @back="onBack"><RouterView /></SettingsLayout>`,
    }
    const router = createRouter({
      history: createWebHashHistory(),
      routes: [
        { path: "/", name: "home", component: { template: "<p>Home</p>" } },
        { path: "/settings", component: Shell, children: [
          { path: "", name: "settings", component: { render: () => null } },
          { path: "preferences", name: "settings-preferences", component: { template: "<h1>Preferences</h1>" } },
          { path: "appearance", name: "settings-appearance", component: { template: "<h1>Appearance</h1>" } },
        ] },
      ],
    })
    const meta = Object.assign(document.createElement("meta"), { name: "theme-color", content: "#fbfbfd" })
    document.head.append(meta)
    await router.push("/"); await router.push("/settings")
    view = mount({ components: { RouterView }, template: "<RouterView />" }, { attachTo: document.body, global: { plugins: [i18n, router] } })
    await flushPromises()

    expect(view.find("[data-mobile-settings]").exists()).toBe(true)
    expect(meta.content).toBe("#f3f4f8")
    expect(view.findAll("[data-settings-index] ul")).toHaveLength(2)
    expect(view.get("[data-settings-back]").text()).toBe("Back to app")
    await view.findAll("[data-settings-index] a")[1]!.trigger("click")
    await flushPromises()
    expect(router.currentRoute.value.name).toBe("settings-appearance")
    expect(view.get("[data-settings-back]").text()).toBe("Settings")
    expect(haptic).toHaveBeenCalledWith("tick")

    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }))
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe("settings"))
    expect(onBack).not.toHaveBeenCalled()
    await view.get("[data-settings-back]").trigger("click")
    expect(onBack).toHaveBeenCalledOnce()
    view.unmount(); view = undefined
    await flushPromises()
    expect(meta.content).toBe("#fbfbfd")
    meta.remove()
  } finally {
    platformClient.haptic = previousHaptic
  }
})
