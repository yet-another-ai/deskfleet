import { getClient } from "@deskfleet/client/platform"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import type { AgentProviderConfig } from "@deskfleet/protocol/provider"
import type { SessionDefaultsSnapshot, SessionDefaultsUpdate } from "@deskfleet/protocol/session-defaults"
import type { SuperCoordinatorOptions } from "@deskfleet/protocol/super-agent"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import ConfirmDialog from "../common/ConfirmDialog.vue"
import UiSelect from "../common/UiSelect.vue"
import NewSessionDefaultsSettings from "./NewSessionDefaultsSettings.vue"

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

function createHarness(initial: SessionDefaultsSnapshot = {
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
    if (method === "_deskfleet/session/create") {
      const p = params as { provider: string; yolo?: boolean }
      return {
        session: {
          id: `s-${calls.length}`,
          provider: p.provider,
          title: "New",
          context: "directory",
          lifecycle: "ready",
          archiveState: "active",
          lastEventSeq: "1",
          ...(p.yolo ? { yolo: true } : {}),
          createdAt: "2026-11-29T00:00:00Z",
          updatedAt: "2026-11-29T00:00:00Z",
        },
        runs: [],
        inputs: [],
        turns: [],
        permissions: [],
        elicitations: [],
      }
    }
    return undefined
  })

  const base = getClient()
  const api = {
    ...base,
    agent: {
      ...base.agent,
      control: control as typeof base.agent.control,
    },
  }
  return { api, control, calls, getState: () => state }
}

function selectByName(wrapper: ReturnType<typeof mount>, name: string) {
  const found = wrapper.findAllComponents(UiSelect).find(comp => comp.props("name") === name)
  if (!found) throw new Error(`UiSelect[name="${name}"] not found`)
  return found
}

afterEach(() => {
  useWorkspaceAgentMode().value = false
  localStorage.clear()
  i18n.global.locale.value = originalLocale
})

test("loads live capabilities, saves independent coordinator/executor/permissionMode defaults, and reloads persisted values", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  useWorkspaceAgentMode().value = true
  const harness = createHarness()
  const mountPanel = () => {
    const pinia = createPinia()
    const wrapper = mount(NewSessionDefaultsSettings, {
      props: { providers: providersFixture, machineId: "m-1" },
      global: {
        plugins: [pinia, i18n],
        provide: { [platformClientKey as symbol]: harness.api },
        stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
      },
    })
    return { pinia, wrapper }
  }

  const first = mountPanel()
  try {
    await flushPromises()
    expect(selectByName(first.wrapper, "coordinatorProvider").props("modelValue")).toBe("__default__")
    expect(selectByName(first.wrapper, "executorProvider").props("modelValue")).toBe("__default__")
    expect(first.wrapper.get("[data-defaults-save]").attributes("disabled")).toBeDefined()

    // Select coordinator independently (claude-code / claude-haiku-4-5 / low)
    selectByName(first.wrapper, "coordinatorProvider").vm.$emit("update:modelValue", "claude-code")
    await flushPromises()
    expect(selectByName(first.wrapper, "coordinatorModel").props("options").map(o => o.value)).toEqual([
      "__default__", "claude-sonnet-4-6", "claude-haiku-4-5",
    ])
    selectByName(first.wrapper, "coordinatorModel").vm.$emit("update:modelValue", "claude-haiku-4-5")
    await flushPromises()
    selectByName(first.wrapper, "coordinatorEffort").vm.$emit("update:modelValue", "low")
    await flushPromises()

    // Select executor independently (codex / o3 / high) + permission mode (read-only)
    selectByName(first.wrapper, "executorProvider").vm.$emit("update:modelValue", "codex")
    await flushPromises()
    expect(selectByName(first.wrapper, "executorModel").props("options").map(o => o.value)).toEqual([
      "__default__", "gpt-5.4", "o3",
    ])
    selectByName(first.wrapper, "executorModel").vm.$emit("update:modelValue", "o3")
    await flushPromises()
    selectByName(first.wrapper, "executorEffort").vm.$emit("update:modelValue", "high")
    selectByName(first.wrapper, "permissionMode").vm.$emit("update:modelValue", "read-only")
    await flushPromises()

    await first.wrapper.get("form").trigger("submit")
    await flushPromises()

    expect(harness.getState().defaults).toEqual({
      coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
    })
  } finally {
    first.wrapper.unmount()
    disposePinia(first.pinia)
  }

  // Reload in a fresh component mount and verify all saved values hydrate accurately.
  const reloaded = mountPanel()
  try {
    await flushPromises()
    expect(selectByName(reloaded.wrapper, "coordinatorProvider").props("modelValue")).toBe("claude-code")
    expect(selectByName(reloaded.wrapper, "coordinatorModel").props("modelValue")).toBe("claude-haiku-4-5")
    expect(selectByName(reloaded.wrapper, "coordinatorEffort").props("modelValue")).toBe("low")
    expect(selectByName(reloaded.wrapper, "executorProvider").props("modelValue")).toBe("codex")
    expect(selectByName(reloaded.wrapper, "executorModel").props("modelValue")).toBe("o3")
    expect(selectByName(reloaded.wrapper, "executorEffort").props("modelValue")).toBe("high")
    expect(selectByName(reloaded.wrapper, "permissionMode").props("modelValue")).toBe("read-only")
  } finally {
    reloaded.wrapper.unmount()
    disposePinia(reloaded.pinia)
  }
})

test("hides coordinator fields while Owner Agent is off, still edits YOLO defaults, and omits coordinator from classic saves", async () => {
  const harness = createHarness({
    defaults: {
      coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
      toolApproval: "manual",
    },
    validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
  })
  useWorkspaceAgentMode().value = false
  const pinia = createPinia()
  const wrapper = mount(NewSessionDefaultsSettings, {
    props: { providers: providersFixture, machineId: "m-1" },
    global: {
      plugins: [pinia, i18n],
      provide: { [platformClientKey as symbol]: harness.api },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  try {
    await flushPromises()
    expect(wrapper.find('[data-session-defaults-group="coordinator"]').exists()).toBe(false)
    expect(wrapper.find('[data-session-defaults-group="toolApproval"]').exists()).toBe(true)
    expect(harness.calls.some(call => call.method === "_deskfleet/session-defaults/coordinator-options")).toBe(false)

    await wrapper.get("[data-defaults-approval-auto]").setValue(true)
    await wrapper.get("form").trigger("submit")
    await flushPromises()
    const confirmFn = wrapper.getComponent(ConfirmDialog).props("confirm") as () => Promise<void>
    await confirmFn()
    await flushPromises()

    expect(harness.getState().defaults).toEqual({
      coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
      toolApproval: "auto",
    })
    const setCall = harness.calls.find(call => call.method === "_deskfleet/session-defaults/set")
    expect(setCall?.params).toEqual({ toolApproval: "auto", confirmAutoApprove: true })

    // Clear all in classic mode must wipe visible defaults without deleting hidden coordinator.
    await wrapper.get("[data-defaults-clear]").trigger("click")
    await flushPromises()
    expect(harness.getState().defaults).toEqual({
      coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
    })
    const clearCall = harness.calls.filter(call => call.method === "_deskfleet/session-defaults/set").at(-1)
    expect(clearCall?.params).toEqual({
      executor: null,
      permissionMode: null,
      toolApproval: null,
    })
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test("hides Clear all while only a hidden coordinator default remains", async () => {
  const harness = createHarness({
    defaults: {
      coordinator: { provider: "claude-code", model: "claude-haiku-4-5", reasoningEffort: "low" },
    },
    validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
  })
  useWorkspaceAgentMode().value = false
  const pinia = createPinia()
  const wrapper = mount(NewSessionDefaultsSettings, {
    props: { providers: providersFixture, machineId: "m-1" },
    global: {
      plugins: [pinia, i18n],
      provide: { [platformClientKey as symbol]: harness.api },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  try {
    await flushPromises()
    expect(wrapper.find("[data-defaults-clear]").exists()).toBe(false)

    useWorkspaceAgentMode().value = true
    await flushPromises()
    expect(wrapper.find("[data-defaults-clear]").exists()).toBe(true)
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }
})

test("enabling default automatic tool approval requires explicit confirmation and surfaces stale fail-closed warnings", async () => {
  const harness = createHarness()
  const pinia = createPinia()
  const wrapper = mount(NewSessionDefaultsSettings, {
    props: { providers: providersFixture, machineId: "m-1" },
    global: {
      plugins: [pinia, i18n],
      provide: { [platformClientKey as symbol]: harness.api },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  try {
    await flushPromises()
    await wrapper.get("[data-defaults-approval-auto]").setValue(true)
    await wrapper.get("form").trigger("submit")
    await flushPromises()

    // ConfirmDialog MUST appear; nothing saved yet!
    const dialog = wrapper.findComponent(ConfirmDialog)
    expect(dialog.exists()).toBe(true)
    expect(harness.calls.some(call => call.method === "_deskfleet/session-defaults/set")).toBe(false)

    // Cancelling leaves saved state untouched.
    dialog.vm.$emit("close")
    await flushPromises()
    expect(harness.calls.some(call => call.method === "_deskfleet/session-defaults/set")).toBe(false)

    // Submitting again and confirming sends confirmAutoApprove: true.
    await wrapper.get("form").trigger("submit")
    await flushPromises()
    const confirmFn = wrapper.getComponent(ConfirmDialog).props("confirm") as () => Promise<void>
    await confirmFn()
    await flushPromises()
    expect(harness.getState().defaults.toolApproval).toBe("auto")
    const setCall = harness.calls.find(call => call.method === "_deskfleet/session-defaults/set")
    expect(setCall?.params).toEqual({ toolApproval: "auto", confirmAutoApprove: true })
  } finally {
    wrapper.unmount()
    disposePinia(pinia)
  }

  // Stale defaults show fail-closed alert banner.
  const staleHarness = createHarness({
    defaults: { permissionMode: { provider: "codex", mode: "old-mode" }, toolApproval: "auto" },
    validation: {
      coordinator: true,
      executor: true,
      permissionMode: false,
      toolApproval: false,
      reasons: {
        permissionMode: "The configured default permission mode is no longer offered by this provider",
        toolApproval: "Automatic tool approval is paused because the default permission mode is invalid; manual confirmation will be used",
      },
    },
  })
  const pinia2 = createPinia()
  const staleWrapper = mount(NewSessionDefaultsSettings, {
    props: { providers: providersFixture, machineId: "m-1" },
    global: {
      plugins: [pinia2, i18n],
      provide: { [platformClientKey as symbol]: staleHarness.api },
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  try {
    await flushPromises()
    const alert = staleWrapper.get("[data-session-defaults-warnings]")
    expect(alert.text()).toContain("no longer offered")
    expect(alert.text()).toContain("manual confirmation will be used")
  } finally {
    staleWrapper.unmount()
    disposePinia(pinia2)
  }
})

test("agent-sessions store applies defaults to new sessions, honors single overrides, keeps existing sessions unchanged, and falls back safely when unconfigured", async () => {
  const harness = createHarness({
    defaults: {
      executor: { provider: "codex", model: "o3", reasoningEffort: "high" },
      permissionMode: { provider: "codex", mode: "read-only" },
      toolApproval: "auto",
    },
    validation: { coordinator: true, executor: true, permissionMode: true, toolApproval: true },
  })
  const pinia = createPinia()
  const Host = { template: "<div />" }
  const app = mount(Host, {
    global: {
      plugins: [pinia, i18n],
      provide: { [platformClientKey as symbol]: harness.api },
    },
  })
  try {
    const providers = useProvidersStore(pinia)
    providers.providers = providersFixture.map(({ id, name, template }) => ({ id, name, template }))
    providers.selectedId = "claude-code"
    providers.ready = true

    const agents = useAgentSessionsStore(pinia)
    // Pre-existing session with manual approval MUST stay unchanged when defaults load or change.
    agents.sessions["existing-1"] = {
      id: "existing-1",
      provider: "claude-code",
      title: "Old",
      context: "directory",
      lifecycle: "ready",
      archiveState: "active",
      lastEventSeq: "1",
      yolo: false,
      createdAt: "2026-11-29T00:00:00Z",
      updatedAt: "2026-11-29T00:00:00Z",
    }

    await agents.loadSessionDefaults()
    expect(providers.selectedId).toBe("codex")
    expect(agents.draftConfiguration).toEqual({
      provider: "codex",
      model: "o3",
      reasoningEffort: "high",
      mode: "read-only",
    })
    expect(agents.draftYolo).toBe(true)
    expect(agents.sessions["existing-1"]?.yolo).toBe(false)

    // Single-creation explicit override (turn YOLO off + choose gpt-5.4/auto) takes precedence!
    agents.markDraftOverride("model")
    agents.markDraftOverride("mode")
    agents.draftConfiguration = { provider: "codex", model: "gpt-5.4", mode: "auto" }
    agents.draftYolo = false

    await agents.create("10", "Overridden", "directory", "codex")
    const createCall = harness.calls.find(call => call.method === "_deskfleet/session/create")
    expect(createCall?.params).toMatchObject({
      provider: "codex",
      model: "gpt-5.4",
      mode: "auto",
      yolo: false,
    })

    // After creation, single-session overrides reset back to saved defaults for the next new session.
    expect(agents.draftYolo).toBe(true)
    expect(agents.draftConfiguration.model).toBe("o3")
    expect(agents.draftConfiguration.mode).toBe("read-only")
    // Existing session still untouched!
    expect(agents.sessions["existing-1"]?.yolo).toBe(false)
    expect(agents.sessions["existing-1"]?.provider).toBe("claude-code")
  } finally {
    app.unmount()
    disposePinia(pinia)
  }
})
