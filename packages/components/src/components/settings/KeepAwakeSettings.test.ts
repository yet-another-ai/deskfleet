import { client as platformClient } from "@deskfleet/client/platform"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { KeepAwakeState } from "@deskfleet/client/settings"
import { i18n } from "../../i18n/index.ts"
import KeepAwakeSettings from "./KeepAwakeSettings.vue"

let wrapper: VueWrapper | undefined

function render() {
  wrapper = mount(KeepAwakeSettings, { global: { plugins: [i18n] } })
  return wrapper
}

beforeEach(() => {
  vi.spyOn(platformClient.settings, "getKeepAwake").mockResolvedValue({ agent: false, remoteControl: false })
})
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  vi.restoreAllMocks()
  i18n.global.locale.value = "en-US"
})

test("waits for saved settings and updates Agent work and remote control switches independently", async () => {
  let loaded!: (state: KeepAwakeState) => void
  vi.mocked(platformClient.settings.getKeepAwake).mockReturnValueOnce(new Promise(resolve => { loaded = resolve }))
  let savedAgent!: (state: KeepAwakeState) => void
  let savedRemote!: (state: KeepAwakeState) => void
  const save = vi.spyOn(platformClient.settings, "setKeepAwake")
    .mockReturnValueOnce(new Promise(resolve => { savedAgent = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { savedRemote = resolve }))
  const view = render()
  const agentToggle = view.get('[role="switch"][aria-labelledby="keep-awake-agent-label"]')
  const remoteToggle = view.get('[role="switch"][aria-labelledby="keep-awake-remote-control-label"]')
  expect(agentToggle.attributes("disabled")).toBeDefined()
  expect(remoteToggle.attributes("disabled")).toBeDefined()
  expect(view.get('[role="status"]').text()).toBe("Loading settings…")

  loaded({ agent: false, remoteControl: false })
  await flushPromises()
  expect(agentToggle.attributes("disabled")).toBeUndefined()
  expect(remoteToggle.attributes("disabled")).toBeUndefined()

  await agentToggle.trigger("click")
  expect(save).toHaveBeenCalledWith({ agent: true })
  expect(agentToggle.attributes("disabled")).toBeDefined()
  expect(agentToggle.attributes("aria-checked")).toBe("false")
  expect(view.get('[role="status"]').text()).toBe("Saving…")
  savedAgent({ agent: true, remoteControl: false })
  await flushPromises()
  expect(agentToggle.attributes("aria-checked")).toBe("true")
  expect(remoteToggle.attributes("aria-checked")).toBe("false")

  await remoteToggle.trigger("click")
  expect(save).toHaveBeenLastCalledWith({ remoteControl: true })
  savedRemote({ agent: true, remoteControl: true })
  await flushPromises()
  expect(remoteToggle.attributes("aria-checked")).toBe("true")
  expect(remoteToggle.attributes("disabled")).toBeUndefined()
})

test("preserves the setting after a rejected change and allows disabling on retry", async () => {
  vi.mocked(platformClient.settings.getKeepAwake).mockResolvedValue({ agent: true, remoteControl: true })
  const save = vi.spyOn(platformClient.settings, "setKeepAwake").mockRejectedValueOnce(new Error("Could not save Keep Awake"))
  const view = render()
  await flushPromises()
  const remoteToggle = view.get('[role="switch"][aria-labelledby="keep-awake-remote-control-label"]')
  await remoteToggle.trigger("click")
  await flushPromises()
  expect(save).toHaveBeenCalledExactlyOnceWith({ remoteControl: false })
  expect(remoteToggle.attributes("aria-checked")).toBe("true")
  expect(remoteToggle.attributes("disabled")).toBeUndefined()
  expect(view.get('[role="alert"]').text()).toBe("Could not save Keep Awake")
  save.mockResolvedValueOnce({ agent: true, remoteControl: false })
  await remoteToggle.trigger("click")
  await flushPromises()
  expect(remoteToggle.attributes("aria-checked")).toBe("false")
  expect(view.find('[role="alert"]').exists()).toBe(false)
})

test("offers a reload after the initial read fails", async () => {
  vi.mocked(platformClient.settings.getKeepAwake).mockRejectedValueOnce(new Error("Settings unavailable"))
  const view = render()
  await flushPromises()
  const switches = view.findAll('[role="switch"]')
  expect(switches).toHaveLength(2)
  for (const toggle of switches) expect(toggle.attributes("disabled")).toBeDefined()
  expect(view.get('[role="alert"]').text()).toBe("Settings unavailable")
  await view.get("button.ui-button").trigger("click")
  await flushPromises()
  for (const toggle of switches) expect(toggle.attributes("disabled")).toBeUndefined()
  expect(view.find('[role="alert"]').exists()).toBe(false)
})

test("wires accessible localized labels and descriptions for both switches across locales", async () => {
  const seenAgentLabels = new Set<string>()
  const seenRemoteLabels = new Set<string>()
  for (const locale of ["en-US", "zh-cmn-Hans-CN", "ja-JP"] as const) {
    i18n.global.locale.value = locale
    const view = render()
    await flushPromises()
    const agentToggle = view.get('[role="switch"][aria-labelledby="keep-awake-agent-label"]')
    const remoteToggle = view.get('[role="switch"][aria-labelledby="keep-awake-remote-control-label"]')
    const agentLabel = view.get(`#${agentToggle.attributes("aria-labelledby")}`).text()
    const agentDescription = view.get(`#${agentToggle.attributes("aria-describedby")}`).text()
    const remoteLabel = view.get(`#${remoteToggle.attributes("aria-labelledby")}`).text()
    const remoteDescription = view.get(`#${remoteToggle.attributes("aria-describedby")}`).text()
    for (const copy of [agentLabel, agentDescription, remoteLabel, remoteDescription]) {
      expect(copy.length).toBeGreaterThan(0)
      expect(copy).not.toMatch(/^settings\./)
    }
    expect(agentLabel).not.toBe(remoteLabel)
    expect(agentDescription).not.toBe(remoteDescription)
    seenAgentLabels.add(agentLabel)
    seenRemoteLabels.add(remoteLabel)
    view.unmount()
    wrapper = undefined
  }
  expect(seenAgentLabels.size).toBe(3)
  expect(seenRemoteLabels.size).toBe(3)
})
