import { client as platformClient } from "@deskfleet/client/platform"
import {
  applyHostSettingsPatch,
  defaultHostSettings,
  HOST_SETTING_DEFINITIONS,
  type HostSettingsPatch,
  type HostSettingsSnapshot,
} from "@deskfleet/protocol/host-settings"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import enUs from "../../../locales/en-US.json" with { type: "json" }
import jaJp from "../../../locales/ja-JP.json" with { type: "json" }
import zhCn from "../../../locales/zh-cmn-Hans-CN.json" with { type: "json" }
import { i18n } from "../../i18n/index.ts"
import UiSelect from "../common/UiSelect.vue"
import { hostSettingPresentation } from "./host-setting-ui.ts"
import HostSettingsSection from "./HostSettingsSection.vue"
import PreferencesSettings from "./PreferencesSettings.vue"
import WorktreeSettings from "./WorktreeSettings.vue"

let wrapper: VueWrapper | undefined

afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.restoreAllMocks()
  i18n.global.locale.value = "en-US"
})

function lookupLocale(messages: Record<string, unknown>, key: string): unknown {
  let cursor: unknown = messages
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object" || !(part in cursor)) return undefined
    cursor = (cursor as Record<string, unknown>)[part]
  }
  return cursor
}

test("every daemon host setting definition has valid translations across all locales", () => {
  const locales = [
    ["en-US", enUs],
    ["zh-cmn-Hans-CN", zhCn],
    ["ja-JP", jaJp],
  ] as const

  for (const def of HOST_SETTING_DEFINITIONS) {
    const ui = hostSettingPresentation(def)
    const keys = [
      ui.labelKey,
      ...(ui.descriptionKey ? [ui.descriptionKey] : []),
      ...(ui.resetLabelKey ? [ui.resetLabelKey] : []),
      ...(ui.chooseLabelKey ? [ui.chooseLabelKey] : []),
      ...(ui.unitKey ? [ui.unitKey] : []),
      ...(ui.optionKeys ? Object.values(ui.optionKeys).flatMap(opt => [opt.labelKey, ...(opt.descriptionKey ? [opt.descriptionKey] : [])]) : []),
    ]
    for (const [localeName, messages] of locales) {
      for (const key of keys) {
        expect(typeof lookupLocale(messages, key), `Missing ${localeName} translation for ${key} (${def.key})`).toBe("string")
      }
    }
  }
})

test("terminal default shell selects discovered shells, validates custom paths, and resets to system default", async () => {
  let current: HostSettingsSnapshot = {
    values: defaultHostSettings(),
    context: {
      defaultWorktreeRoot: "/home/user/.deskfleet/worktrees",
      systemDefaultShell: "/bin/zsh",
      availableShells: [
        { path: "/bin/zsh", label: "zsh (/bin/zsh)" },
        { path: "/opt/homebrew/bin/fish", label: "fish (/opt/homebrew/bin/fish)" },
      ],
    },
  }
  vi.spyOn(platformClient.settings, "getHostSettings").mockImplementation(async () => structuredClone(current))
  const patchSpy = vi.spyOn(platformClient.settings, "patchHostSettings").mockImplementation(async (patch: HostSettingsPatch) => {
    current = { ...current, values: applyHostSettingsPatch(current.values, patch) }
    return structuredClone(current)
  })

  wrapper = mount(HostSettingsSection, {
    props: { prefix: "terminal" },
    global: { plugins: [i18n] },
  })
  await flushPromises()

  const select = wrapper.getComponent(UiSelect)
  expect(select.props("modelValue")).toBe("__system__")

  select.vm.$emit("update:modelValue", "/opt/homebrew/bin/fish")
  await flushPromises()
  expect(patchSpy).toHaveBeenCalledWith({ "terminal.defaultShell": "/opt/homebrew/bin/fish" })
  expect(select.props("modelValue")).toBe("/opt/homebrew/bin/fish")

  await wrapper.get('[aria-label="Use system default shell"]').trigger("click")
  await flushPromises()
  expect(patchSpy).toHaveBeenLastCalledWith({ "terminal.defaultShell": null })
  expect(select.props("modelValue")).toBe("__system__")

  select.vm.$emit("update:modelValue", "__custom__")
  await flushPromises()
  const input = wrapper.get('input[name="terminal.defaultShell"]')
  expect(input.attributes("autocomplete")).toBe("off")
  expect(input.attributes("autocorrect")).toBe("off")
  await input.setValue("fish")
  patchSpy.mockClear()
  const saveButton = wrapper.findAll("button").find(btn => btn.text() === "Save")!
  await saveButton.trigger("click")
  await flushPromises()
  expect(patchSpy).not.toHaveBeenCalled()
  expect(input.attributes("aria-invalid")).toBe("true")
  expect(wrapper.get('[role="alert"]').text()).toBe("Enter an absolute executable path.")

  await input.setValue("/usr/local/bin/nu")
  expect(input.attributes("aria-invalid")).toBeUndefined()
  await saveButton.trigger("click")
  await flushPromises()
  expect(patchSpy).toHaveBeenCalledExactlyOnceWith({ "terminal.defaultShell": "/usr/local/bin/nu" })
  expect(wrapper.find('input[name="terminal.defaultShell"]').exists()).toBe(false)
  expect(select.props("modelValue")).toBe("/usr/local/bin/nu")
})

test("removableArtifacts validates and saves comma-separated paths", async () => {
  let current: HostSettingsSnapshot = {
    values: defaultHostSettings(),
    context: { defaultWorktreeRoot: "/home/user/.deskfleet/worktrees", systemDefaultShell: "/bin/zsh", availableShells: [] },
  }
  vi.spyOn(platformClient.settings, "getHostSettings").mockImplementation(async () => structuredClone(current))
  const patchSpy = vi.spyOn(platformClient.settings, "patchHostSettings").mockImplementation(async (patch: HostSettingsPatch) => {
    current = { ...current, values: applyHostSettingsPatch(current.values, patch) }
    return structuredClone(current)
  })

  wrapper = mount(HostSettingsSection, { props: { keys: ["worktrees.cleanup.removableArtifacts"] }, global: { plugins: [i18n] } })
  await flushPromises()
  await wrapper.get('[aria-controls="worktree-removableArtifacts-row"]').trigger("click")
  await flushPromises()

  const input = wrapper.get('input[name="worktrees.cleanup.removableArtifacts"]')
  const saveButton = wrapper.findAll("button").find(btn => btn.text() === "Save")!

  await input.setValue("../escape")
  await saveButton.trigger("click")
  await flushPromises()
  expect(patchSpy).not.toHaveBeenCalled()
  expect(input.attributes("aria-invalid")).toBe("true")

  await input.setValue("target, node_modules")
  await saveButton.trigger("click")
  await flushPromises()
  expect(patchSpy).toHaveBeenCalledExactlyOnceWith({ "worktrees.cleanup.removableArtifacts": ["target", "node_modules"] })
  expect((input.element as HTMLInputElement).value).toBe("target, node_modules")

  await input.setValue("")
  await saveButton.trigger("click")
  await flushPromises()
  expect(patchSpy).toHaveBeenLastCalledWith({ "worktrees.cleanup.removableArtifacts": [] })
})

test("settings views render every daemon host setting declared in the protocol schema", async () => {
  const preferences = mount(PreferencesSettings, { global: { plugins: [i18n] } })
  const worktrees = mount(WorktreeSettings, { global: { plugins: [i18n] } })
  try {
    await flushPromises()
    await worktrees.get('[aria-controls="worktree-settled-row worktree-unchanged-row worktree-protection-row worktree-removableArtifacts-row"]').trigger("click")
    await flushPromises()
    const html = `${preferences.html()}\n${worktrees.html()}`
    for (const def of HOST_SETTING_DEFINITIONS) {
      if (def.attachedTo) continue
      const ui = hostSettingPresentation(def)
      expect(html, `Missing rendered setting row for ${def.key}`).toContain(`id="${ui.labelId}"`)
    }
  } finally {
    preferences.unmount()
    worktrees.unmount()
  }
})
