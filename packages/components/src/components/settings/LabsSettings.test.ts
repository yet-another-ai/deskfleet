import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import { configureClient, getClient } from "@deskfleet/client/platform"
import type { AgentProviderConfig } from "@deskfleet/protocol/provider"
import type { SessionDefaultsSnapshot, SessionDefaultsUpdate } from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { computed, ref } from "vue"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { router } from "../../router/index.ts"
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import SettingsView from "../../views/SettingsView.vue"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiSelect from "../common/UiSelect.vue"
import LabsSettings from "./LabsSettings.vue"
import { mockSuperAgentApi } from "../../test/super-agent.ts"

const host = getClient()
const originalLocale = i18n.global.locale.value

const providersFixture: AgentProviderConfig[] = [
  { id: "codex", template: "codex", name: "Codex", env: {} },
  { id: "claude-code", template: "claude-code", name: "Claude Code", env: {} },
]

function configFor(provider: string): AgentConfiguration {
  return {
    provider: { id: provider, name: provider === "codex" ? "Codex" : "Claude Code" },
    models: {
      id: "model",
      currentValue: provider === "codex" ? "gpt-5.4" : "claude-sonnet-4-6",
      options: provider === "codex"
        ? [{ id: "gpt-5.4", name: "GPT-5.4" }, { id: "o3", name: "o3" }]
        : [{ id: "claude-sonnet-4-6", name: "Sonnet" }, { id: "claude-opus-4-6", name: "Opus" }],
    },
    reasoningEfforts: {
      id: "reasoning_effort",
      currentValue: "medium",
      options: [{ id: "low", name: "Low" }, { id: "medium", name: "Medium" }, { id: "high", name: "High" }],
    },
    modes: {
      id: "mode",
      currentValue: provider === "codex" ? "auto" : "default",
      options: provider === "codex"
        ? [{ id: "read-only", name: "Read Only" }, { id: "auto", name: "Auto" }, { id: "full-access", name: "Full Access" }]
        : [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }],
    },
  }
}

function coordinatorCatalogFor(provider: string): SuperCoordinatorOptions {
  if (provider === "claude-code") {
    return {
      models: [
        { id: "claude-sonnet-4-6", name: "Sonnet", reasoningEfforts: ["low", "medium"] },
        { id: "claude-haiku-4-5", name: "Haiku", reasoningEfforts: ["low"] },
      ],
      defaultModel: "claude-sonnet-4-6",
      defaultReasoningEfforts: ["low", "medium"],
    }
  }
  return {
    models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoningEfforts: ["low", "high"] }],
    defaultModel: "gpt-5.4",
    defaultReasoningEfforts: ["low", "high"],
  }
}

function createFakeAccount(machineOnline = true): AccountSession {
  const machine = {
    id: "m-1",
    teamId: "team-1",
    name: "Studio Mac",
    online: machineOnline,
    originId: "origin-1",
    localMachineId: "local-1",
    capabilities: { superAgent: true, desktop: false },
  }
  const machines = ref([machine])
  const machineId = ref<string | undefined>(machine.id)
  return {
    account: ref({ serverUrl: "https://fleet.example", siteAdmin: false, user: { id: "u-1", name: "Ada" } }),
    site: ref(undefined),
    teamId: ref("team-1"),
    machines,
    machineId,
    machine: computed(() => machines.value.find(item => item.id === machineId.value)),
    localMachineId: computed(() => machine.id),
    selectMachine: vi.fn((id: string) => { machineId.value = id }),
    openSettings: vi.fn(),
  } as unknown as AccountSession
}

function createDefaultsHarness(initial: SessionDefaultsSnapshot = {
  defaults: {},
  validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
}) {
  let state: SessionDefaultsSnapshot = structuredClone(initial)
  const calls: { method: string; params: unknown }[] = []
  const control = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params })
    if (method === "_deskfleet/session-defaults/get") return structuredClone(state)
    if (method === "_deskfleet/session-defaults/set") {
      const update = params as SessionDefaultsUpdate
      if (update.toolApproval === "auto" && update.confirmAutoApprove !== true) {
        throw new Error("Explicit confirmation is required")
      }
      const next = structuredClone(state.defaults)
      if (update.coordinator !== undefined) {
        if (update.coordinator === null) delete next.coordinator
        else next.coordinator = structuredClone(update.coordinator)
      }
      if (update.executor !== undefined) {
        if (update.executor === null) delete next.executor
        else next.executor = structuredClone(update.executor)
      }
      if (update.permissionMode !== undefined) {
        if (update.permissionMode === null) delete next.permissionMode
        else next.permissionMode = structuredClone(update.permissionMode)
      }
      if (update.toolApproval !== undefined) {
        if (update.toolApproval === null) delete next.toolApproval
        else next.toolApproval = update.toolApproval
      }
      state = {
        defaults: next,
        validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
      }
      return structuredClone(state)
    }
    if (method === "_deskfleet/session-defaults/coordinator-options") {
      const p = params as { provider: string }
      return coordinatorCatalogFor(p.provider)
    }
    if (method === "_deskfleet/agent/configuration") {
      const p = params as { provider: string }
      return configFor(p.provider)
    }
    return undefined
  })

  const providersList = vi.fn(async () => ({
    revision: "rev-1",
    shellEnvironmentDefault: true,
    templates: [],
    providers: providersFixture,
  }))

  const api = {
    ...host,
    platform: "darwin" as const,
    target: { id: "m-1", teamId: "team-1", local: true },
    localChannels: { open: vi.fn(), close: vi.fn(), send: vi.fn(), onEvent: vi.fn(() => () => {}) },
    superAgent: mockSuperAgentApi(),
    providers: {
      ...host.providers,
      list: providersList,
    },
    agent: {
      ...host.agent,
      control: control as typeof host.agent.control,
    },
  }
  return { api, control, providersList, calls, getState: () => state }
}

function selectByName(wrapper: VueWrapper, name: string) {
  const found = wrapper.findAllComponents(UiSelect).find(comp => comp.props("name") === name)
  if (!found) throw new Error(`UiSelect[name="${name}"] not found`)
  return found
}

let activeWrapper: VueWrapper | undefined
let activePinia: Pinia | undefined

afterEach(async () => {
  activeWrapper?.unmount()
  activeWrapper = undefined
  if (activePinia) {
    disposePinia(activePinia)
    activePinia = undefined
  }
  useWorkspaceAgentMode().value = false
  localStorage.clear()
  i18n.global.locale.value = originalLocale
  configureClient(host)
  await router.replace("/")
})

test("places Labs directly above About, keeps New Session Defaults as a first-class settings entry, and keeps Labs reachable after disabling Owner Agent", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const harness = createDefaultsHarness()
  const account = createFakeAccount(true)
  configureClient(harness.api)
  activePinia = createPinia()

  await router.push("/settings/preferences")
  activeWrapper = mount(SettingsView, {
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: harness.api,
        [accountSessionKey as symbol]: account,
      },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  await flushPromises()

  // 1. Verify top-level navigation order: Labs sits immediately above About, with a standalone session-defaults entry.
  const navLinks = () => activeWrapper!.findAll("nav a")
  const hrefs = navLinks().map(link => link.attributes("href"))
  const labsIndex = hrefs.indexOf("#/settings/labs")
  const aboutIndex = hrefs.indexOf("#/settings/about")
  expect(labsIndex).toBeGreaterThan(-1)
  expect(aboutIndex).toBe(labsIndex + 1)
  expect(hrefs).toContain("#/settings/session-defaults")
  expect(navLinks()[labsIndex]!.text()).toBe("实验室")
  expect(navLinks()[aboutIndex]!.text()).toBe("关于")

  // 2. Preferences no longer renders Super Agent settings or New Session Defaults.
  expect(activeWrapper.get("h1").text()).toBe("偏好设置")
  expect(activeWrapper.find("[data-super-agent-settings]").exists()).toBe(false)
  expect(activeWrapper.find('[name="super-agent-mode"]').exists()).toBe(false)
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(false)

  // 3. /settings/session-defaults is a real page, not a Labs redirect.
  await router.push("/settings/session-defaults")
  await flushPromises()
  expect(router.currentRoute.value.name).toBe("settings-session-defaults")
  expect(activeWrapper.get("h1").text()).toBe("新会话默认值")
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(true)

  // 4. With Owner Agent OFF, Labs still exposes the switch and does not host session defaults.
  await router.push("/settings/labs")
  await flushPromises()
  expect(activeWrapper.get("h1").text()).toBe("实验室")
  expect(activeWrapper.get('[aria-labelledby="workspace-agent-mode"]').attributes("aria-checked")).toBe("false")
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(false)

  // 5. Enable Owner Agent -> defaults stay on the dedicated page, not inside Labs.
  await activeWrapper.get('[aria-labelledby="workspace-agent-mode"]').trigger("click")
  await flushPromises()
  expect(useWorkspaceAgentMode().value).toBe(true)
  expect(activeWrapper.find("[data-super-agent-settings] [data-session-defaults]").exists()).toBe(false)

  await activeWrapper.get('[aria-labelledby="workspace-agent-mode"]').trigger("click")
  await flushPromises()
  expect(useWorkspaceAgentMode().value).toBe(false)
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(false)

  // Labs remains in navigation directly above About even while Owner Agent is disabled.
  await navLinks().find(link => link.attributes("href") === "#/settings/preferences")!.trigger("click")
  await flushPromises()
  expect(activeWrapper.get("h1").text()).toBe("偏好设置")
  expect(activeWrapper.find("[data-super-agent-settings]").exists()).toBe(false)

  const afterDisableHrefs = navLinks().map(link => link.attributes("href"))
  expect(afterDisableHrefs.indexOf("#/settings/about")).toBe(afterDisableHrefs.indexOf("#/settings/labs") + 1)
  expect(afterDisableHrefs).toContain("#/settings/session-defaults")

  await navLinks().find(link => link.attributes("href") === "#/settings/labs")!.trigger("click")
  await flushPromises()
  expect(activeWrapper.get("h1").text()).toBe("实验室")
  await activeWrapper.get('[aria-labelledby="workspace-agent-mode"]').trigger("click")
  await flushPromises()
  expect(useWorkspaceAgentMode().value).toBe(true)
  expect(activeWrapper.find("[data-super-agent-settings] [data-session-defaults]").exists()).toBe(false)
})

test("keeps New Session Defaults editable after disabling Owner Agent, hides coordinator fields, and preserves saved YOLO defaults", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const harness = createDefaultsHarness()
  const account = createFakeAccount(true)
  configureClient(harness.api)
  activePinia = createPinia()
  useFleetStore(activePinia)

  activeWrapper = mount(LabsSettings, {
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: harness.api,
        [accountSessionKey as symbol]: account,
      },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  await flushPromises()

  // Labs hosts Owner Agent controls only — never the session-defaults editor.
  expect(activeWrapper.get("h1").text()).toBe("实验室")
  expect(activeWrapper.get("#workspace-agent-heading").text()).toBe("Owner Agent")
  expect(activeWrapper.get("#workspace-agent-mode").text()).toBe("在项目中使用Owner Agent")
  expect(activeWrapper.get('[aria-labelledby="workspace-agent-mode"]').attributes("aria-checked")).toBe("false")
  expect(activeWrapper.find("[data-super-agent-session-defaults]").exists()).toBe(false)
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(false)
  expect(harness.providersList).not.toHaveBeenCalled()
  expect(harness.calls).toHaveLength(0)

  activeWrapper.unmount()

  // Open the dedicated session-defaults page while Owner Agent is OFF.
  await router.push("/settings/session-defaults")
  activeWrapper = mount(SettingsView, {
    global: {
      plugins: [activePinia, router, i18n],
      provide: {
        [platformClientKey as symbol]: harness.api,
        [accountSessionKey as symbol]: account,
      },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  await flushPromises()

  expect(router.currentRoute.value.name).toBe("settings-session-defaults")
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(true)
  expect(activeWrapper.find('[data-session-defaults-group="coordinator"]').exists()).toBe(false)
  expect(activeWrapper.find('[data-session-defaults-group="executor"]').exists()).toBe(true)
  expect(activeWrapper.find('[data-session-defaults-group="permissionMode"]').exists()).toBe(true)
  expect(activeWrapper.find('[data-session-defaults-group="toolApproval"]').exists()).toBe(true)

  // Configure classic defaults including YOLO auto-approval while Owner Agent stays off.
  selectByName(activeWrapper, "executorProvider").vm.$emit("update:modelValue", "codex")
  await flushPromises()
  selectByName(activeWrapper, "executorModel").vm.$emit("update:modelValue", "o3")
  await flushPromises()
  selectByName(activeWrapper, "executorEffort").vm.$emit("update:modelValue", "high")
  selectByName(activeWrapper, "permissionMode").vm.$emit("update:modelValue", "read-only")
  await activeWrapper.get("[data-defaults-approval-auto]").setValue(true)
  await flushPromises()

  await activeWrapper.get("[data-session-defaults] form").trigger("submit")
  await flushPromises()
  const confirmFn = activeWrapper.getComponent(ConfirmDialog).props("confirm") as () => Promise<void>
  await confirmFn()
  await flushPromises()

  const savedSnapshot = structuredClone(harness.getState().defaults)
  expect(savedSnapshot).toEqual({
    executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
    permissionMode: { provider: "codex", mode: "read-only" },
    toolApproval: "auto",
  })

  // Enable Owner Agent -> coordinator fields appear on the same page without clearing YOLO.
  useWorkspaceAgentMode().value = true
  await flushPromises()
  expect(activeWrapper.find('[data-session-defaults-group="coordinator"]').exists()).toBe(true)
  expect(activeWrapper.get('[data-session-defaults-group="coordinator"]').text()).toContain("Owner Agent")
  expect(activeWrapper.get('[data-session-defaults-group="coordinator"]').text()).not.toContain("Super Agent")
  expect((activeWrapper.get<HTMLInputElement>("[data-defaults-approval-auto]").element).checked).toBe(true)
  expect(harness.getState().defaults).toEqual(savedSnapshot)

  selectByName(activeWrapper, "coordinatorProvider").vm.$emit("update:modelValue", "claude-code")
  await flushPromises()
  selectByName(activeWrapper, "coordinatorModel").vm.$emit("update:modelValue", "claude-haiku-4-5")
  await flushPromises()
  selectByName(activeWrapper, "coordinatorEffort").vm.$emit("update:modelValue", "low")
  await flushPromises()
  await activeWrapper.get("[data-session-defaults] form").trigger("submit")
  await flushPromises()

  const withCoordinator = structuredClone(harness.getState().defaults)
  expect(withCoordinator).toEqual({
    coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
    executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
    permissionMode: { provider: "codex", mode: "read-only" },
    toolApproval: "auto",
  })

  const setCountBeforeDisable = harness.calls.filter(call => call.method === "_deskfleet/session-defaults/set").length

  // Turn Owner Agent OFF -> coordinator hides, persisted YOLO/defaults remain editable and unchanged.
  useWorkspaceAgentMode().value = false
  await flushPromises()
  expect(activeWrapper.find('[data-session-defaults-group="coordinator"]').exists()).toBe(false)
  expect(activeWrapper.find("[data-session-defaults]").exists()).toBe(true)
  expect(harness.calls.filter(call => call.method === "_deskfleet/session-defaults/set")).toHaveLength(setCountBeforeDisable)
  expect(harness.getState().defaults).toEqual(withCoordinator)
  expect(selectByName(activeWrapper, "executorProvider").props("modelValue")).toBe("codex")
  expect(selectByName(activeWrapper, "executorModel").props("modelValue")).toBe("o3")
  expect(selectByName(activeWrapper, "executorEffort").props("modelValue")).toBe("high")
  expect(selectByName(activeWrapper, "permissionMode").props("modelValue")).toBe("read-only")
  expect((activeWrapper.get<HTMLInputElement>("[data-defaults-approval-auto]").element).checked).toBe(true)

  // Disable YOLO while Owner Agent remains off — the settings entry point stays available.
  await activeWrapper.get("[data-defaults-approval-manual]").setValue(true)
  await flushPromises()
  await activeWrapper.get("[data-session-defaults] form").trigger("submit")
  await flushPromises()
  expect(harness.getState().defaults.toolApproval).toBe("manual")
  expect(harness.getState().defaults.coordinator).toEqual(withCoordinator.coordinator)
})

test("hides Labs from settings navigation on plain Web clients without workspace navigation support", async () => {
  const webApi = { ...host, platform: "web" as const, localChannels: undefined, superAgent: undefined, remoteWorkspaceAgent: undefined }
  configureClient(webApi)
  activePinia = createPinia()

  await router.push("/settings/preferences")
  activeWrapper = mount(SettingsView, {
    global: {
      plugins: [activePinia, router, i18n],
      provide: { [platformClientKey as symbol]: webApi },
    },
  })
  await flushPromises()

  const hrefs = activeWrapper.findAll("nav a").map(link => link.attributes("href"))
  expect(hrefs).not.toContain("#/settings/labs")
  // Session defaults follows machine/Agents availability, not the Labs experiment gate.
  expect(hrefs.includes("#/settings/session-defaults")).toBe(hrefs.includes("#/settings/agents"))
  expect(hrefs.at(-1)).toBe("#/settings/about")
})
