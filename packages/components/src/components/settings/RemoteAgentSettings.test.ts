import { client } from "@deskfleet/client/platform"
import { applyHostSettingsPatch, defaultHostSettings, type HostSettingsPatch, type HostSettingsSnapshot } from "@deskfleet/protocol/host-settings"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import RemoteAgentSettings from "./RemoteAgentSettings.vue"

let view: VueWrapper | undefined
afterEach(() => { view?.unmount(); vi.restoreAllMocks(); i18n.global.locale.value = "en-US" })
const render = () => view = mount(RemoteAgentSettings, { global: { plugins: [i18n] } })

function makeSnapshot(patch: HostSettingsPatch = {}): HostSettingsSnapshot {
  return {
    values: applyHostSettingsPatch(defaultHostSettings(), patch),
    context: {
      defaultWorktreeRoot: "/home/user/.deskfleet/worktrees",
      systemDefaultShell: "/bin/zsh",
      availableShells: [{ path: "/bin/zsh", label: "zsh (/bin/zsh)" }],
    },
  }
}

test("loads permissions and only shows a change after it is saved", async () => {
  let loaded!: (value: HostSettingsSnapshot) => void
  let saved!: (value: HostSettingsSnapshot) => void
  vi.spyOn(client.settings, "getHostSettings").mockImplementation(() => new Promise(resolve => { loaded = resolve }))
  const save = vi.spyOn(client.settings, "patchHostSettings").mockImplementation(() => new Promise(resolve => { saved = resolve }))
  const wrapper = render()
  const [read, operate, _sessions, workspaces] = wrapper.findAll('[role="switch"]')
  expect(read!.attributes("disabled")).toBeDefined()
  loaded(makeSnapshot({ "remoteAgents.allowRead": false, "remoteAgents.allowOperate": true }))
  await flushPromises()
  expect(operate!.attributes("aria-checked")).toBe("true")
  expect(workspaces!.attributes("aria-checked")).toBe("false")
  await read!.trigger("click")
  expect(save).toHaveBeenCalledExactlyOnceWith({ "remoteAgents.allowRead": true })
  expect(read!.attributes("aria-checked")).toBe("false")
  expect(operate!.attributes("disabled")).toBeDefined()
  saved(makeSnapshot({ "remoteAgents.allowRead": true, "remoteAgents.allowOperate": true }))
  await flushPromises()
  expect(read!.attributes("aria-checked")).toBe("true")
  await workspaces!.trigger("click")
  expect(save).toHaveBeenLastCalledWith({ "remoteAgents.allowWorkspaces": true })
  saved(makeSnapshot({ "remoteAgents.allowRead": true, "remoteAgents.allowOperate": true, "remoteAgents.allowWorkspaces": true }))
  await flushPromises()
  expect(workspaces!.attributes("aria-checked")).toBe("true")
})

test("Super Agent, local delegation and port forwarding can be changed independently", async () => {
  let current = makeSnapshot({ "remoteAgents.allowRead": true, "remoteAgents.allowWorkspaces": true })
  vi.spyOn(client.settings, "getHostSettings").mockImplementation(async () => structuredClone(current))
  const save = vi.spyOn(client.settings, "patchHostSettings").mockImplementation(async patch => {
    current = { ...current, values: applyHostSettingsPatch(current.values, patch) }
    return structuredClone(current)
  })
  const wrapper = render()
  await flushPromises()
  const superAgent = wrapper.get('[aria-labelledby="remote-agents-allowSuperAgent-label"]')
  expect(superAgent.attributes("aria-checked")).toBe("false")
  await superAgent.trigger("click")
  await flushPromises()
  expect(save).toHaveBeenLastCalledWith({ "remoteAgents.allowSuperAgent": true })
  expect(superAgent.attributes("aria-checked")).toBe("true")
  const crossWorkspace = wrapper.get('[aria-labelledby="remote-agents-allowLocalCrossWorkspace-label"]')
  expect(crossWorkspace.attributes("aria-checked")).toBe("false")
  await crossWorkspace.trigger("click")
  await flushPromises()
  expect(save).toHaveBeenLastCalledWith({ "remoteAgents.allowLocalCrossWorkspace": true })
  expect(crossWorkspace.attributes("aria-checked")).toBe("true")
  const ports = wrapper.get('[aria-labelledby="remote-agents-allowPortForwarding-label"]')
  expect(ports.attributes("aria-checked")).toBe("false")
  expect(ports.attributes("aria-describedby")).toBe("remote-agents-allowPortForwarding-description")
  await ports.trigger("click")
  await flushPromises()
  expect(save).toHaveBeenLastCalledWith({ "remoteAgents.allowPortForwarding": true })
  expect(ports.attributes("aria-checked")).toBe("true")
  await wrapper.get('[aria-labelledby="remote-agents-allowRead-label"]').trigger("click")
  await flushPromises()
  expect(save).toHaveBeenLastCalledWith({ "remoteAgents.allowRead": false })
})

test("failed saves retain the confirmed permissions and failed loads can be retried", async () => {
  vi.spyOn(client.settings, "getHostSettings")
    .mockRejectedValueOnce(new Error("Load failed"))
    .mockResolvedValue(makeSnapshot({ "remoteAgents.allowRead": true }))
  vi.spyOn(client.settings, "patchHostSettings").mockRejectedValue(new Error("Save failed"))
  const wrapper = render()
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toBe("Load failed")
  await wrapper.get("button.ui-button").trigger("click")
  await flushPromises()
  const read = wrapper.findAll('[role="switch"]')[0]!
  await read.trigger("click")
  await flushPromises()
  expect(read.attributes("aria-checked")).toBe("true")
  expect(read.attributes("disabled")).toBeUndefined()
  expect(wrapper.get('[role="alert"]').text()).toBe("Save failed")
})

test("Chinese preferences explain the separate permissions", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const wrapper = render()
  await flushPromises()
  expect(wrapper.text()).toContain("允许 Super Agent 使用本机")
  expect(wrapper.text()).toContain("允许其它机器上的 Agent 读取本机")
  expect(wrapper.text()).toContain("允许其它机器上的 Agent 操作本机")
  expect(wrapper.text()).toContain("允许其它机器上的 Agent 在本机启动会话并发送消息")
  expect(wrapper.text()).toContain("允许其它机器上的 Agent 在本机创建工作区")
  expect(wrapper.text()).toContain("允许其它机器上的 Agent 转发本机端口")
  expect(wrapper.text()).toContain("允许工作区会话跨本地工作区委派任务")
  expect(wrapper.text()).toContain("读取对话由独立开关控制")
})
