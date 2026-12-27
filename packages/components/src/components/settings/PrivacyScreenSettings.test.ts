import { client as platformClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { PrivacyScreenState } from "@deskfleet/client/settings"
import { i18n } from "../../i18n/index.ts"
import PrivacyScreenSettings from "./PrivacyScreenSettings.vue"

let wrapper: VueWrapper | undefined
const originalPlatform = platformClient.platform

function render() {
  wrapper = mount(PrivacyScreenSettings, { global: { plugins: [i18n] } })
  return wrapper
}

beforeEach(() => {
  platformClient.platform = "darwin"
  vi.spyOn(platformClient.settings, "getPrivacyScreen").mockResolvedValue({ enabled: false })
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  platformClient.platform = originalPlatform
  vi.restoreAllMocks()
  i18n.global.locale.value = "en-US"
})

test("hides the privacy screen control on Linux hosts", async () => {
  platformClient.platform = "linux"
  const get = vi.spyOn(platformClient.settings, "getPrivacyScreen")
  const view = render()
  await flushPromises()
  expect(view.find('[role="switch"]').exists()).toBe(false)
  expect(get).not.toHaveBeenCalled()
})

test("waits for the saved setting and reflects the confirmed result after saving", async () => {
  let loaded!: (state: PrivacyScreenState) => void
  vi.mocked(platformClient.settings.getPrivacyScreen!).mockReturnValueOnce(new Promise(resolve => { loaded = resolve }))
  let saved!: (state: PrivacyScreenState) => void
  const save = vi.spyOn(platformClient.settings, "setPrivacyScreen").mockReturnValueOnce(new Promise(resolve => { saved = resolve }))
  const view = render()
  const toggle = view.get('[role="switch"]')
  expect(toggle.attributes("disabled")).toBeDefined()
  expect(view.get('[role="status"]').text()).toBe("Loading settings…")
  loaded({ enabled: false })
  await flushPromises()
  expect(toggle.attributes("disabled")).toBeUndefined()
  await toggle.trigger("click")
  expect(save).toHaveBeenCalledExactlyOnceWith(true)
  expect(toggle.attributes("disabled")).toBeDefined()
  expect(toggle.attributes("aria-checked")).toBe("false")
  expect(view.get('[role="status"]').text()).toBe("Saving…")
  saved({ enabled: true })
  await flushPromises()
  expect(toggle.attributes("aria-checked")).toBe("true")
  expect(toggle.attributes("disabled")).toBeUndefined()
})

test("preserves the setting after a rejected change and offers a reload after initial failure", async () => {
  vi.mocked(platformClient.settings.getPrivacyScreen!).mockRejectedValueOnce(new Error("Settings unavailable"))
  const view = render()
  await flushPromises()
  expect(view.get('[role="switch"]').attributes("disabled")).toBeDefined()
  expect(view.get('[role="alert"]').text()).toBe("Settings unavailable")
  await view.get("button.ui-button").trigger("click")
  await flushPromises()
  expect(view.get('[role="switch"]').attributes("disabled")).toBeUndefined()

  vi.spyOn(platformClient.settings, "setPrivacyScreen").mockRejectedValueOnce(new Error("Could not save privacy screen"))
  await view.get('[role="switch"]').trigger("click")
  await flushPromises()
  expect(view.get('[role="switch"]').attributes("aria-checked")).toBe("false")
  expect(view.get('[role="alert"]').text()).toBe("Could not save privacy screen")
})

test.each([
  ["en-US", "Privacy screen", "Cover this computer's display while someone is connected to its remote desktop, hiding its contents from people nearby."],
  ["zh-cmn-Hans-CN", "隐私屏", "当有人连接此电脑的远程桌面时遮挡本机屏幕，防止附近的人看到屏幕内容。"],
  ["ja-JP", "プライバシースクリーン", "誰かがこのコンピューターのリモートデスクトップに接続している間、周囲の人に画面を見られないよう表示を隠します。"],
] as const)("explains the privacy screen behavior in %s", async (locale, label, description) => {
  i18n.global.locale.value = locale
  const view = render()
  await flushPromises()
  const toggle = view.get('[role="switch"]')
  expect(view.get(`#${toggle.attributes("aria-labelledby")}`).text()).toBe(label)
  expect(view.get(`#${toggle.attributes("aria-describedby")}`).text()).toBe(description)
})
