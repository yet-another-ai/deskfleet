import { configureClient, getClient } from "@deskfleet/client/platform"
import { DEFAULT_APPEARANCE_SETTINGS, DEFAULT_INTERFACE_FONT, DEFAULT_TERMINAL_FONT, type AppearanceSettings } from "@deskfleet/client/appearance"
import { resolveTerminalTheme } from "@deskfleet/client/terminal-theme"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { defineComponent } from "vue"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import AccountShell from "../../AccountShell.vue"
import { createUiShellContainer, pushScopedUiShell } from "../../core/container.ts"
import { i18n } from "../../i18n/index.ts"
import { christmasUiPlugin } from "../../plugins/christmas/plugin.ts"
import { router } from "../../router/index.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { fakeCentral } from "../../test/central.ts"
import { selectOption } from "../../test/controls.ts"
import AppearanceSettingsView from "./AppearanceSettings.vue"

const host = getClient()
let pinia: ReturnType<typeof createPinia>
let view: VueWrapper | undefined
const get = vi.fn(async (): Promise<AppearanceSettings> => ({ ...DEFAULT_APPEARANCE_SETTINGS }))
const set = vi.fn(async (value: AppearanceSettings): Promise<AppearanceSettings> => ({ ...value }))
const TerminalSurfaceStub = defineComponent({
  name: "TerminalSurface",
  props: { fontFamily: String, ligatures: Boolean, theme: Object, banner: String, scrollback: Number },
  template: '<div data-terminal-surface-stub />',
})
const stubs = { TerminalSurface: TerminalSurfaceStub }

beforeEach(() => {
  localStorage.clear()
  pinia = createPinia()
  setActivePinia(pinia)
  get.mockReset().mockResolvedValue({ ...DEFAULT_APPEARANCE_SETTINGS })
  set.mockReset().mockImplementation(async value => ({ ...value }))
  configureClient({ ...host, appearance: { get, set, onChanged: () => () => {} } })
  i18n.global.locale.value = "en-US"
})

afterEach(async () => {
  view?.unmount()
  view = undefined
  disposePinia(pinia)
  configureClient(host)
  document.documentElement.removeAttribute("style")
  document.documentElement.lang = "en-US"
  i18n.global.locale.value = "en-US"
  await router.replace("/")
})

async function render() {
  view = mount(AppearanceSettingsView, { attachTo: document.body, global: { plugins: [pinia, i18n], stubs } })
  await flushPromises()
  return view
}

test("changes iOS interface text size live, restores it on restart, and can reset it", async () => {
  const applyScale = vi.fn()
  configureClient({ ...host, platform: "web", mobile: true, appearance: undefined, setInterfaceTextScale: applyScale })
  const selector = '[data-control-name="appearance-text-size"]'
  const wrapper = await render()
  expect(wrapper.get(selector).text()).toContain("100% (default)")
  await selectOption(wrapper, selector, "130%")
  expect(applyScale).toHaveBeenLastCalledWith(130)
  wrapper.unmount()
  disposePinia(pinia)
  pinia = createPinia()
  setActivePinia(pinia)
  applyScale.mockClear()
  const reopened = await render()
  expect(applyScale).toHaveBeenCalledWith(130)
  expect(reopened.get(selector).text()).toContain("130%")
  await selectOption(reopened, selector, "100% (default)")
  expect(applyScale).toHaveBeenLastCalledWith(100)
})

test("changes macOS desktop interface text size live, persists across restart, and leaves default unset until changed", async () => {
  let saved: AppearanceSettings = { ...DEFAULT_APPEARANCE_SETTINGS }
  get.mockImplementation(async () => ({ ...saved }))
  set.mockImplementation(async value => { saved = { ...value }; return { ...saved } })
  const applyScale = vi.fn((percent: number) => {
    if (percent === 100) document.documentElement.style.removeProperty("--ui-text-scale")
    else document.documentElement.style.setProperty("--ui-text-scale", String(percent / 100))
  })
  configureClient({
    ...host,
    platform: "darwin",
    appearance: { get, set, onChanged: () => () => {} },
    setInterfaceTextScale: applyScale,
  })
  const selector = '[data-control-name="appearance-text-size"]'
  const wrapper = await render()
  expect(wrapper.get(selector).text()).toContain("100% (default)")
  expect(document.documentElement.style.getPropertyValue("--ui-text-scale")).toBe("")
  expect(saved.interfaceTextScale).toBeUndefined()

  await selectOption(wrapper, selector, "85%")
  expect(saved.interfaceTextScale).toBe(85)
  expect(document.documentElement.style.getPropertyValue("--ui-text-scale")).toBe("0.85")

  await selectOption(wrapper, selector, "150%")
  expect(saved.interfaceTextScale).toBe(150)
  expect(document.documentElement.style.getPropertyValue("--ui-text-scale")).toBe("1.5")

  wrapper.unmount()
  disposePinia(pinia)
  pinia = createPinia()
  setActivePinia(pinia)
  document.documentElement.style.removeProperty("--ui-text-scale")
  const reopened = await render()
  expect(reopened.get(selector).text()).toContain("150%")
  expect(document.documentElement.style.getPropertyValue("--ui-text-scale")).toBe("1.5")

  await selectOption(reopened, selector, "100% (default)")
  expect(saved.interfaceTextScale).toBe(100)
  expect(document.documentElement.style.getPropertyValue("--ui-text-scale")).toBe("")
})

test("hides the text size picker on clients without native text scaling", async () => {
  const wrapper = await render()
  expect(wrapper.find('[data-control-name="appearance-text-size"]').exists()).toBe(false)
})

test("changes theme through preview radios and translates their labels live", async () => {
  const wrapper = await render()
  const theme = (value: string) => wrapper.get(`[data-appearance-theme="${value}"]`)
  expect(theme("system").attributes("role")).toBe("radio")
  expect(theme("system").attributes("aria-checked")).toBe("true")
  expect(theme("light").attributes("aria-checked")).toBe("false")
  await theme("dark").trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, theme: "dark" })
  expect(theme("dark").attributes("aria-checked")).toBe("true")
  expect(theme("system").attributes("aria-checked")).toBe("false")
  expect(document.documentElement.style.colorScheme).toBe("dark")
  await selectOption(wrapper, '[data-control-name="appearance-language"]', "简体中文")
  expect(wrapper.get("h1").text()).toBe("外观")
  expect(theme("dark").text()).toBe("深色")
  expect(theme("dark").attributes("aria-label")).toBe("深色")
  expect(theme("system").attributes("aria-label")).toBe("跟随系统")
  await theme("system").trigger("click")
  await flushPromises()
  expect(theme("system").attributes("aria-checked")).toBe("true")
  expect(document.documentElement.style.colorScheme).toBe("light dark")
  await theme("light").trigger("click")
  await flushPromises()
  expect(theme("light").attributes("aria-checked")).toBe("true")
  expect(theme("system").attributes("aria-checked")).toBe("false")
  expect(document.documentElement.style.colorScheme).toBe("light")
  await selectOption(wrapper, '[data-control-name="appearance-language"]', "English")
  expect(wrapper.get("h1").text()).toBe("Appearance")
  expect(theme("light").text()).toBe("Light")
})

test("selects Japanese, saves its locale, and translates the settings immediately", async () => {
  const wrapper = await render()
  await selectOption(wrapper, '[data-control-name="appearance-language"]', "日本語")
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, language: "ja-JP" })
  expect(wrapper.get("h1").text()).toBe("外観")
  expect(wrapper.get('[data-control-name="appearance-language"]').text()).toContain("日本語")
  expect(document.documentElement.lang).toBe("ja-JP")
  await selectOption(wrapper, '[data-control-name="appearance-language"]', "English")
  expect(wrapper.get("h1").text()).toBe("Appearance")
  expect(document.documentElement.lang).toBe("en-US")
})

test("previews font drafts and saves full CSS fallback lists on commit", async () => {
  const wrapper = await render()
  const font = '"Cascadia Code", "Noto Sans Mono CJK SC", monospace'
  const input = wrapper.get<HTMLInputElement>('#appearance-terminal-font')
  input.element.value = font
  await input.trigger("input")
  expect(set).not.toHaveBeenCalled()
  expect(wrapper.getComponent(TerminalSurfaceStub).props("fontFamily")).toBe(font)
  expect(useAppearanceStore(pinia).settings.terminalFont).toBe("")
  await input.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, terminalFont: font })
  expect(useAppearanceStore(pinia).terminalFont).toBe(font)
  await wrapper.get<HTMLInputElement>('#appearance-interface-font').setValue('"Inter", sans-serif')
  await flushPromises()
  expect(useAppearanceStore(pinia).interfaceFont).toBe('"Inter", sans-serif')
  await input.setValue("")
  await wrapper.get<HTMLInputElement>('#appearance-interface-font').setValue("")
  await flushPromises()
  expect(useAppearanceStore(pinia).terminalFont).toBe(DEFAULT_TERMINAL_FONT)
  expect(useAppearanceStore(pinia).interfaceFont).toBe(DEFAULT_INTERFACE_FONT)
  expect(wrapper.getComponent(TerminalSurfaceStub).props("fontFamily")).toBe(DEFAULT_TERMINAL_FONT)
})

test("ligature switch updates the saved setting and terminal preview", async () => {
  const wrapper = await render()
  const toggle = wrapper.get('[role="switch"][aria-labelledby="appearance-terminal-ligatures-label"]')
  expect(toggle.attributes("aria-checked")).toBe("false")
  expect(wrapper.getComponent(TerminalSurfaceStub).props("ligatures")).toBe(false)
  await toggle.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, terminalLigatures: true })
  expect(useAppearanceStore(pinia).settings.terminalLigatures).toBe(true)
  expect(toggle.attributes("aria-checked")).toBe("true")
  expect(wrapper.getComponent(TerminalSurfaceStub).props("ligatures")).toBe(true)
  await toggle.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith(DEFAULT_APPEARANCE_SETTINGS)
  expect(useAppearanceStore(pinia).settings.terminalLigatures).toBe(false)
  expect(wrapper.getComponent(TerminalSurfaceStub).props("ligatures")).toBe(false)
})

test("reading spotlight switch defaults off and persists when enabled", async () => {
  const wrapper = await render()
  const toggle = wrapper.get('[role="switch"][aria-labelledby="appearance-reading-spotlight-label"]')
  expect(wrapper.get("#appearance-reading-spotlight-label").text()).toBe("Reading spotlight")
  expect(toggle.attributes("aria-checked")).toBe("false")
  expect(useAppearanceStore(pinia).settings.readingSpotlight).toBe(false)
  expect(useAppearanceStore(pinia).settings.readingSpotlightStyle).toBe("aside")
  expect(wrapper.find('[data-control-name="appearance-reading-spotlight-style"]').exists()).toBe(false)
  await toggle.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, readingSpotlight: true })
  expect(useAppearanceStore(pinia).settings.readingSpotlight).toBe(true)
  expect(toggle.attributes("aria-checked")).toBe("true")
  expect(wrapper.get('[data-control-name="appearance-reading-spotlight-style"]').text()).toContain("Aside")
  await selectOption(wrapper, '[data-control-name="appearance-reading-spotlight-style"]', "Under")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, readingSpotlight: true, readingSpotlightStyle: "under" })
  expect(useAppearanceStore(pinia).settings.readingSpotlightStyle).toBe("under")
  await toggle.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, readingSpotlightStyle: "under" })
  expect(useAppearanceStore(pinia).settings.readingSpotlight).toBe(false)
})

test("adjusts theme hue slider with live shade preview, toggles RGB cycling, and resets to default", async () => {
  const wrapper = await render()
  const appearance = useAppearanceStore(pinia)
  const slider = wrapper.get<HTMLInputElement>("[data-theme-hue-slider]")
  const reset = wrapper.get<HTMLButtonElement>("[data-theme-color-reset]")
  const rgbToggle = wrapper.get('[role="switch"][aria-labelledby="appearance-theme-color-rgb-label"]')
  const shades = wrapper.findAll("[data-theme-shade]")

  expect(shades).toHaveLength(11)
  expect(shades[0]!.text()).toBe("50")
  expect(shades[10]!.text()).toBe("950")
  expect(reset.element.disabled).toBe(true)
  expect(slider.element.disabled).toBe(false)
  const initialShade500 = shades[5]!.attributes("style")

  slider.element.value = "140"
  await slider.trigger("input")
  expect(set).not.toHaveBeenCalled()
  expect(appearance.themeHue).not.toBe(140)
  await expect.poll(() => appearance.themeHue, { timeout: 2000 }).toBe(140)
  expect(shades[5]!.attributes("style")).not.toBe(initialShade500)
  expect(document.documentElement.style.getPropertyValue("--ui-color-accent")).toContain("oklch(")
  expect(reset.element.disabled).toBe(false)

  await slider.trigger("change")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, themeHue: 140, themeHueDynamic: false })
  expect(appearance.settings.themeHue).toBe(140)

  await rgbToggle.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, themeHue: 140, themeHueDynamic: true })
  expect(appearance.settings.themeHueDynamic).toBe(true)
  expect(slider.element.disabled).toBe(true)

  await reset.trigger("click")
  await flushPromises()
  expect(set).toHaveBeenLastCalledWith(DEFAULT_APPEARANCE_SETTINGS)
  expect(appearance.settings.themeHue).toBeNull()
  expect(appearance.settings.themeHueDynamic).toBe(false)
  expect(slider.element.disabled).toBe(false)
  expect(reset.element.disabled).toBe(true)
  expect(document.documentElement.style.getPropertyValue("--ui-color-accent")).toBe("")
})

test("keeps a failed font edit available to retry", async () => {
  set.mockRejectedValueOnce(new Error("Could not save appearance"))
  const wrapper = await render()
  const input = wrapper.get<HTMLInputElement>('#appearance-terminal-font')
  await input.setValue('"JetBrains Mono", monospace')
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe("Could not save appearance")
  expect(input.element.value).toBe('"JetBrains Mono", monospace')
  expect(useAppearanceStore(pinia).settings.terminalFont).toBe("")
  await input.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(useAppearanceStore(pinia).settings.terminalFont).toBe('"JetBrains Mono", monospace')
})

test("configures separate light and dark terminal presets and color overrides with live tab preview", async () => {
  const wrapper = await render()
  const appearance = useAppearanceStore(pinia)
  await wrapper.get('[data-appearance-theme="dark"]').trigger("click")
  await wrapper.get('[data-terminal-theme="catppuccin-mocha"]').trigger("click")
  await flushPromises()
  expect(wrapper.find('[data-terminal-theme-mode="light"]').exists()).toBe(false)

  await wrapper.get('[role="switch"][aria-labelledby="appearance-terminal-separate-themes-label"]').trigger("click")
  await flushPromises()
  expect(wrapper.get('[data-terminal-theme-mode="dark"]').attributes("aria-checked")).toBe("true")
  expect(wrapper.getComponent(TerminalSurfaceStub).props("theme")).toEqual(resolveTerminalTheme("catppuccin-mocha"))

  await wrapper.get('[data-terminal-theme-mode="light"]').trigger("click")
  await flushPromises()
  expect(wrapper.getComponent(TerminalSurfaceStub).props("theme")).toEqual(resolveTerminalTheme("catppuccin-latte"))
  expect(appearance.terminalTheme).toEqual(resolveTerminalTheme("catppuccin-mocha"))

  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-background-hex").setValue("#f5f5f5")
  await flushPromises()
  expect(appearance.settings.terminalLightColors).toEqual({ background: "#f5f5f5" })
  expect(appearance.settings.terminalColors).toEqual({})

  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex").setValue("#broken")
  expect(wrapper.get('[role="alert"]').text()).toContain("6-digit hex")
  await wrapper.get('[data-terminal-theme-mode="dark"]').trigger("click")
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)

  await wrapper.get('[data-terminal-theme-mode="light"]').trigger("click")
  await wrapper.get("[data-terminal-colors-reset]").trigger("click")
  await flushPromises()
  expect(appearance.settings.terminalLightColors).toEqual({})
  expect(appearance.settings.terminalTheme).toBe("catppuccin-mocha")
})

test("selects a terminal preset, customizes its colors, and resets to that preset", async () => {
  const wrapper = await render()
  const appearance = useAppearanceStore(pinia)
  await wrapper.get('[data-terminal-theme="dracula"]').trigger("click")
  await flushPromises()
  expect(appearance.settings.terminalTheme).toBe("dracula")
  expect(wrapper.get('[data-terminal-theme="dracula"]').attributes("aria-checked")).toBe("true")
  let background = wrapper.get<HTMLInputElement>("#appearance-terminal-color-background-hex")
  expect(background.element.value).toBe(resolveTerminalTheme("dracula").background)
  await background.setValue("#192B3D")
  await flushPromises()
  expect(appearance.settings.terminalColors).toEqual({ background: "#192b3d" })
  expect(appearance.terminalTheme.background).toBe("#192b3d")
  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-brightRed").setValue("#aabbcc")
  await flushPromises()
  expect(appearance.settings.terminalColors).toEqual({ background: "#192b3d", brightRed: "#aabbcc" })
  await wrapper.get("[data-terminal-colors-reset]").trigger("click")
  await flushPromises()
  expect(appearance.settings.terminalTheme).toBe("dracula")
  expect(appearance.settings.terminalColors).toEqual({})
  background = wrapper.get<HTMLInputElement>("#appearance-terminal-color-background-hex")
  expect(background.element.value).toBe(resolveTerminalTheme("dracula").background)
  await background.setValue("#123456")
  await flushPromises()
  await wrapper.get('[data-terminal-theme="solarized-light"]').trigger("click")
  await flushPromises()
  expect(appearance.settings.terminalColors).toEqual({})
  expect(appearance.terminalTheme.background).toBe(resolveTerminalTheme("solarized-light").background)
})

test("reset and preset selection discard stale drafts even when the underlying color stays the same", async () => {
  const wrapper = await render()
  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-background-hex").setValue("#123456")
  await flushPromises()
  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex").setValue("#broken")
  expect(wrapper.get('[role="alert"]').text()).toContain("6-digit hex")
  await wrapper.get("[data-terminal-colors-reset]").trigger("click")
  await flushPromises()
  expect(wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex").element.value).toBe(resolveTerminalTheme("deskfleet").foreground)
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)

  await wrapper.get('[data-terminal-theme="dracula"]').trigger("click")
  await flushPromises()
  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-brightWhite-hex").setValue("#broken")
  await wrapper.get('[data-terminal-theme="one-dark"]').trigger("click")
  await flushPromises()
  expect(wrapper.get<HTMLInputElement>("#appearance-terminal-color-brightWhite-hex").element.value).toBe("#ffffff")
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
})

test("a failed reset preserves color drafts for retry", async () => {
  const wrapper = await render()
  const appearance = useAppearanceStore(pinia)
  await wrapper.get<HTMLInputElement>("#appearance-terminal-color-background-hex").setValue("#123456")
  await flushPromises()
  const foreground = wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex")
  set.mockRejectedValueOnce(new Error("Could not save appearance"))
  await foreground.setValue("#aabbcc")
  await flushPromises()
  set.mockRejectedValueOnce(new Error("Could not save appearance"))
  await wrapper.get("[data-terminal-colors-reset]").trigger("click")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe("Could not save appearance")
  expect(appearance.settings.terminalColors).toEqual({ background: "#123456" })
  expect(wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex").element).toBe(foreground.element)
  expect(foreground.element.value).toBe("#aabbcc")
  await wrapper.get("[data-terminal-colors-reset]").trigger("click")
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex").element.value).toBe(resolveTerminalTheme("deskfleet").foreground)
})

test("rejects invalid hex colors and preserves a failed color edit for retry", async () => {
  const wrapper = await render()
  const input = wrapper.get<HTMLInputElement>("#appearance-terminal-color-foreground-hex")
  await input.setValue("#nope")
  expect(input.attributes("aria-invalid")).toBe("true")
  expect(wrapper.get('[role="alert"]').text()).toContain("6-digit hex")
  expect(set).not.toHaveBeenCalled()
  set.mockRejectedValueOnce(new Error("Could not save appearance"))
  await input.setValue("#aabbcc")
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe("Could not save appearance")
  expect(input.element.value).toBe("#aabbcc")
  expect(useAppearanceStore(pinia).settings.terminalColors).toEqual({})
  await input.trigger("keydown", { key: "Enter" })
  await flushPromises()
  expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  expect(useAppearanceStore(pinia).settings.terminalColors).toEqual({ foreground: "#aabbcc" })
})

test("selects an interface theme plugin in Appearance Settings and persists the preference", async () => {
  const shell = createUiShellContainer({ plugins: [christmasUiPlugin] })
  await shell.start()
  const popShell = pushScopedUiShell(shell)
  try {
    const wrapper = await render()
    const selector = '[data-control-name="appearance-interface-theme"]'
    expect(wrapper.get(selector).text()).toContain("Auto")
    await selectOption(wrapper, selector, "Christmas")
    await flushPromises()
    expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, interfaceTheme: "christmas" })
    expect(useAppearanceStore(pinia).settings.interfaceTheme).toBe("christmas")

    await selectOption(wrapper, selector, "Default")
    await flushPromises()
    expect(set).toHaveBeenLastCalledWith({ ...DEFAULT_APPEARANCE_SETTINGS, interfaceTheme: "default" })
    expect(useAppearanceStore(pinia).settings.interfaceTheme).toBe("default")
  } finally {
    popShell()
    await shell.dispose()
  }
})

test("hides the interface theme picker when no theme plugins are registered", async () => {
  const wrapper = await render()
  expect(wrapper.find('[data-control-name="appearance-interface-theme"]').exists()).toBe(false)
})

test.each(["win32", "web"] as const)("appearance is available without a machine on %s", async platform => {
  const { central } = fakeCentral()
  const api = { ...getClient(), platform, central }
  configureClient(api)
  view = mount(AccountShell, { props: { host: api }, attachTo: document.body, global: { plugins: [pinia, i18n, router], stubs } })
  await flushPromises()
  const settingsNavigation = vi.spyOn(router, "push")
  await view.get('button[aria-label="Settings"]').trigger("click")
  expect(settingsNavigation).toHaveBeenCalledExactlyOnceWith({ name: "settings-preferences" })
  // The first visit loads lazy settings modules; await navigation before checking the rendered page.
  await settingsNavigation.mock.results[0]!.value
  settingsNavigation.mockRestore()
  await flushPromises()
  const appearanceNavigation = vi.spyOn(router, "replace")
  await view.get('nav a[href="#/settings/appearance"]').trigger("click")
  expect(appearanceNavigation).toHaveBeenCalledExactlyOnceWith({ name: "settings-appearance" })
  await appearanceNavigation.mock.results[0]!.value
  appearanceNavigation.mockRestore()
  await flushPromises()
  expect(view.get("h1").text()).toBe("Appearance")
  expect(view.get<HTMLInputElement>('#appearance-terminal-font').element.disabled).toBe(false)
  expect(router.currentRoute.value.path).toBe("/settings/appearance")
})
