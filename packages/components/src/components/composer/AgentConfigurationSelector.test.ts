import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import type { AgentConfiguration } from "@deskfleet/client/agent-configuration"
import { client as platformClient } from "@deskfleet/client/platform"
import { HttpError, requestDiagnostics } from "@deskfleet/client/request-diagnostics"
import { i18n } from "../../i18n/index.ts"
import { AgentClient } from "../../services/agent-client.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { agentSnapshot } from "../../test/agent.ts"
import AgentConfigurationSelector from "./AgentConfigurationSelector.vue"
import SessionComposer from "./SessionComposer.vue"

const storageKey = "deskfleet.agent-configuration"
const wrappers: VueWrapper[] = []
let pinia: ReturnType<typeof createPinia>
let agents: ReturnType<typeof useAgentSessionsStore>
let providersChanged = () => {}
function configuration(model = "sequoia", effort = "medium"): AgentConfiguration {
  return {
    provider: { id: "codex", name: "Codex" },
    models: { id: "model", currentValue: model, options: [{ id: "sequoia", name: "Sequoia" }, { id: "orbit", name: "Orbit" }] },
    reasoningEfforts: { id: "reasoning_effort", currentValue: effort, options: [{ id: "medium", name: "Medium" }, { id: "high", name: "High" }] },
    modes: null,
  }
}
function nativeConfiguration(mode = "acceptEdits", model = "sequoia", effort = "medium"): AgentConfiguration {
  return {
    ...configuration(model, effort),
    modes: { id: "mode", currentValue: mode, options: [
      { id: "acceptEdits", name: "Accept edits", description: "Automatically approve file edits." },
      { id: "auto", name: "Auto", description: "Review tool permissions automatically." },
      { id: "plan", name: "Plan", description: "Plan before making changes." },
    ] },
  }
}
function genericConfiguration(fast = false, agent = "general"): AgentConfiguration {
  return {
    ...nativeConfiguration(),
    configOptions: [
      { id: "model", name: "Model", category: "model", type: "select", currentValue: "sequoia", options: [
        { group: "featured", name: "Featured models", options: [{ value: "sequoia", name: "Sequoia" }, { value: "orbit", name: "Orbit" }] },
      ] },
      { id: "fast", name: "Fast mode", description: "Faster responses.", category: "model_config", type: "boolean", currentValue: fast },
      { id: "agent", name: "Specialist", description: "Choose an agent.", type: "select", currentValue: agent, options: [
        { group: "available", name: "Available specialists", options: [{ value: "general", name: "General" }, { value: "reviewer", name: "Reviewer", description: "Review changes." }] },
      ] },
    ],
  }
}
function deferredConfiguration() {
  let resolve!: (value: AgentConfiguration) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<AgentConfiguration>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}
function render(workspaceId = "11") {
  const view = mount(AgentConfigurationSelector, { attachTo: document.body, props: { workspaceId }, global: { plugins: [i18n, pinia] } })
  wrappers.push(view)
  return view
}
const trigger = (view: VueWrapper) => view.get("[data-agent-configuration-trigger]")
const content = (_view: VueWrapper) => new DOMWrapper(document.body)
const row = (view: VueWrapper, control: string) => content(view).get(`[data-agent-control="${control}"]`)
const options = (view: VueWrapper) => content(view).findAll('[role="menuitemradio"]')
async function choose(view: VueWrapper, control: string, value: string): Promise<void> {
  await row(view, control).trigger("click")
  await content(view).get(`[role="menuitemradio"][data-value="${value}"]`).trigger("click")
  await flushPromises()
}
beforeEach(() => {
  window.localStorage.clear()
  pinia = createPinia(); setActivePinia(pinia)
  vi.spyOn(platformClient.providers, "onChanged").mockImplementation(listener => { providersChanged = listener; return () => {} })
  agents = useAgentSessionsStore()
  const providers = useProvidersStore()
  providers.providers = [{ id: "codex", name: "Codex", template: "codex" }]
  providers.selectedId = "codex"
  providers.ready = providers.loaded = true
  providers.revision = "registry-1"
  agents.sessions["30"] = agentSnapshot().session
  vi.spyOn(agents, "agentConfiguration").mockResolvedValue(configuration())
  vi.spyOn(agents, "releaseAgentConfiguration").mockResolvedValue()
  vi.spyOn(agents, "agentUsage").mockResolvedValue([])
})
afterEach(() => {
  for (const view of wrappers.splice(0)) view.unmount()
  disposePinia(pinia); vi.restoreAllMocks(); window.localStorage.clear()
  i18n.global.locale.value = "en-US"
})

test("opens a compact configuration menu and dynamically populates checked submenus", async () => {
  const loaded = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(loaded.promise)
  const view = render()
  expect(api).not.toHaveBeenCalled()
  expect(content(view).find('[role="menu"]').exists()).toBe(false)
  await trigger(view).trigger("keydown", { key: "ArrowDown" }); await flushPromises()
  expect(api).toHaveBeenCalledExactlyOnceWith({ probeId: expect.any(String), provider: "codex", workspaceId: "11", cache: true, includeMatrix: false, preview: true })
  expect(content(view).findAll("[data-agent-control]")).toHaveLength(4)
  expect(row(view, "agent").text()).toBe("AgentCodex")
  expect(document.activeElement).toBe(row(view, "agent").element)
  expect(row(view, "model").attributes("data-disabled")).toBeDefined()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
  expect(row(view, "mode").attributes("data-disabled")).toBeDefined()
  expect(content(view).get('[role="status"]').text()).toBe("Reading configuration from the agent…")
  expect(view.emitted("loading")?.at(-1)).toEqual([false])
  loaded.resolve(configuration()); await flushPromises()
  expect(row(view, "model").text()).toBe("ModelSequoia")
  expect(row(view, "reasoning").text()).toBe("ReasoningMedium")
  await row(view, "model").trigger("click")
  expect(options(view).map(option => [option.attributes("data-value"), option.text(), option.attributes("aria-checked")])).toEqual([["sequoia", "Sequoia", "true"], ["orbit", "Orbit", "false"]])
  await row(view, "model").trigger("keydown", { key: "ArrowRight" }); await flushPromises()
  expect(document.activeElement).toBe(options(view)[0]!.element)
  expect(view.find("select").exists()).toBe(false)
})

test("provider boolean and grouped custom selectors retain metadata and confirmed draft choices", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(genericConfiguration())
  const view = render()
  await trigger(view).trigger("click"); await flushPromises()
  expect(content(view).findAll('[data-agent-config-id="model"]')).toHaveLength(0)
  expect(content(view).get('[data-agent-config-id="fast"]').attributes("aria-checked")).toBe("false")
  expect(content(view).get('[data-agent-config-id="fast"]').text()).toContain("Faster responses.")
  await row(view, "model").trigger("click")
  expect(content(view).text()).toContain("Featured models")
  await row(view, "model").trigger("click")
  const pending = deferredConfiguration()
  api.mockReturnValueOnce(pending.promise)
  await content(view).get('[data-agent-config-id="fast"]').trigger("click"); await flushPromises()
  expect(api.mock.calls.at(-1)![0]).toMatchObject({ configValues: { fast: true }, restore: { configValues: { fast: false, agent: "general" } } })
  expect(content(view).get('[data-agent-config-id="fast"]').attributes("aria-checked")).toBe("false")
  expect(content(view).get('[data-agent-config-id="agent"]').attributes("data-disabled")).toBeDefined()
  pending.resolve(genericConfiguration(true)); await flushPromises()
  expect(content(view).get('[data-agent-config-id="fast"]').attributes("aria-checked")).toBe("true")
  expect(agents.draftConfiguration.configValues).toEqual({ fast: true, agent: "general" })
  api.mockResolvedValueOnce(genericConfiguration(true, "reviewer"))
  await content(view).get('[data-agent-config-id="agent"]').trigger("click"); await flushPromises()
  expect(content(view).text()).toContain("Available specialists")
  expect(content(view).text()).toContain("Review changes.")
  await content(view).get('[role="menuitemradio"][data-value="reviewer"]').trigger("click"); await flushPromises()
  expect(api.mock.calls.at(-1)![0]).toMatchObject({ configValues: { agent: "reviewer" }, restore: { configValues: { fast: true, agent: "general" } } })
  expect(agents.draftConfiguration.configValues).toEqual({ fast: true, agent: "reviewer" })
})

test("generic live changes use the audited Session configuration API and retain false values", async () => {
  agents.configurations["30"] = genericConfiguration(true)
  vi.spyOn(agents, "sessionConfiguration").mockResolvedValue(agents.configurations["30"]!)
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async id => {
    agents.configurations[id] = genericConfiguration(false)
    return agents.configurations[id]!
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  await trigger(view).trigger("click"); await flushPromises()
  await content(view).get('[data-agent-config-id="fast"]').trigger("click"); await flushPromises()
  expect(configure).toHaveBeenCalledExactlyOnceWith("30", { configValues: { fast: false } })
  expect(content(view).get('[data-agent-config-id="fast"]').attributes("aria-checked")).toBe("false")
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
})

test("controlled draft configuration discovers and edits form-local choices without changing composer defaults", async () => {
  const defaults = { provider: "codex", model: "sequoia", reasoningEffort: "medium", mode: "acceptEdits" }
  agents.draftConfiguration = { ...defaults }
  await flushPromises()
  const persisted = window.localStorage.getItem(storageKey)
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(nativeConfiguration("plan", "orbit", "high"))
  const view = mount(AgentConfigurationSelector, {
    attachTo: document.body,
    props: { workspaceId: "11", providerId: "codex", selection: { provider: "codex", model: "orbit", reasoningEffort: "high", mode: "plan" }, "onUpdate:selection": value => { void view.setProps({ selection: value }) } },
    global: { plugins: [i18n, pinia] },
  })
  wrappers.push(view)
  await trigger(view).trigger("click"); await flushPromises()
  expect(api).toHaveBeenCalledExactlyOnceWith({ probeId: expect.any(String), provider: "codex", workspaceId: "11", model: "orbit", reasoningEffort: "high", mode: "plan", cache: true, includeMatrix: false, preview: true })
  expect(agents.draftConfiguration).toEqual(defaults)
  api.mockResolvedValueOnce(nativeConfiguration("auto", "orbit", "high"))
  await choose(view, "mode", "auto")
  expect(view.props("selection")).toEqual({ provider: "codex", model: "orbit", reasoningEffort: "high", mode: "auto" })
  expect(trigger(view).text()).toBe("Orbit High")
  expect(agents.draftConfiguration).toEqual(defaults)
  expect(window.localStorage.getItem(storageKey)).toBe(persisted)
})

test("displays a model preview before a persisted choice is confirmed, without applying provider defaults", async () => {
  const saved = { provider: "codex", model: "orbit", reasoningEffort: "high" }
  agents.draftConfiguration = { ...saved }
  const confirmed = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration)
    .mockResolvedValueOnce({ ...configuration(), selectionPending: true })
    .mockReturnValueOnce(confirmed.promise)
  const view = render()
  await trigger(view).trigger("click"); await flushPromises()
  const params = { provider: "codex", workspaceId: "11", model: "orbit", reasoningEffort: "high", cache: true, includeMatrix: false, probeId: expect.any(String) }
  expect(api.mock.calls.map(([request]) => request)).toEqual([{ ...params, preview: true }, params])
  expect(api.mock.calls[0]![0].probeId).toBe(api.mock.calls[1]![0].probeId)
  expect(agents.draftConfiguration).toEqual(saved)
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
  expect(view.emitted("loading")?.at(-1)).toEqual([false])
  await row(view, "model").trigger("click")
  expect(options(view).map(option => option.text())).toEqual(["Sequoia", "Orbit"])
  confirmed.resolve(configuration("orbit", "high")); await flushPromises()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeUndefined()
  expect(view.emitted("loading")?.at(-1)).toEqual([false])
  expect(agents.draftConfiguration).toEqual(saved)
})

test("enables reasoning when the selected model advertises effort levels", async () => {
  const providers = useProvidersStore()
  providers.providers = [{ id: "cursor", name: "Cursor", template: "cursor" }, { id: "grok", name: "Grok", template: "grok" }]
  providers.selectedId = "cursor"
  const cursor = {
    provider: { id: "cursor", name: "Cursor" },
    models: { id: "model", currentValue: "grok-4.6", options: [{ id: "grok-4.6", name: "Grok 4.6" }, { id: "composer-2.5", name: "Composer 2.5" }] },
    reasoningEfforts: { id: "effort", currentValue: "high", options: [{ id: "low", name: "Low" }, { id: "high", name: "High", description: "Deeper reasoning" }] },
    modes: null,
  }
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(cursor)
  const view = render()
  await trigger(view).trigger("click")
  await flushPromises()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeUndefined()
  expect(row(view, "reasoning").text()).toBe("ReasoningHigh")
  expect(row(view, "mode").attributes("data-disabled")).toBeDefined()
  await row(view, "reasoning").trigger("click")
  expect(options(view).map(option => option.text()).join("\n")).toContain("Deeper reasoning")
  await content(view).get('[role="menuitemradio"][data-value="low"]').trigger("click")
  await flushPromises()
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "cursor", reasoningEffort: "low", workspaceId: "11" }))
})

test("changes a model before offering its supported reasoning choices", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const next = { ...configuration("orbit"), reasoningEfforts: { id: "reasoning_effort", currentValue: "minimal", options: [{ id: "minimal", name: "Minimal" }, { id: "careful", name: "Agent careful" }] } }
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(next)
  await choose(view, "model", "orbit")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "codex", model: "orbit", workspaceId: "11" }))
  expect(row(view, "reasoning").attributes("data-value")).toBe("minimal")
  await row(view, "reasoning").trigger("click")
  expect(options(view).map(option => option.text())).toEqual(["Minimal", "Agent careful"])
  api.mockResolvedValueOnce({ ...next, reasoningEfforts: { ...next.reasoningEfforts, currentValue: "careful" } })
  await choose(view, "reasoning", "careful")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "codex", reasoningEffort: "careful", workspaceId: "11" }))
})

test("shows native mode names and descriptions and saves only the agent's confirmed choice", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(nativeConfiguration())
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  expect(row(view, "mode").text()).toBe("模式Accept edits")
  await row(view, "mode").trigger("click")
  expect(options(view).map(option => option.attributes("data-value"))).toEqual(["acceptEdits", "auto", "plan"])
  expect(options(view)[1]!.text()).toContain("Review tool permissions automatically.")
  await content(view).get('[role="menuitemradio"][data-value="auto"]').trigger("click"); await flushPromises()
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "codex", workspaceId: "11", mode: "auto" }))
  // An unsupported auto mode can be accepted with a native fallback.
  expect(row(view, "mode").attributes("data-value")).toBe("acceptEdits")
  expect(agents.draftConfiguration.mode).toBe("acceptEdits")
  expect(JSON.parse(window.localStorage.getItem(storageKey)!).mode).toBe("acceptEdits")
  api.mockRejectedValueOnce(new Error("Mode change rejected"))
  await choose(view, "mode", "plan")
  expect(row(view, "mode").attributes("data-value")).toBe("acceptEdits")
  expect(content(view).get('[role="alert"]').text()).toBe("Mode change rejected")
})

test("draft model changes accept native dependent choices, while mode changes preserve model and effort", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(nativeConfiguration("auto", "sequoia", "high"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  api.mockResolvedValueOnce(nativeConfiguration("acceptEdits", "orbit"))
  await choose(view, "model", "orbit")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "codex", workspaceId: "11", model: "orbit" }))
  expect(agents.draftConfiguration).toEqual({ provider: "codex", model: "orbit", reasoningEffort: "medium", mode: "acceptEdits" })
  api.mockResolvedValueOnce(nativeConfiguration("acceptEdits", "orbit", "high"))
  await choose(view, "reasoning", "high")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "codex", workspaceId: "11", reasoningEffort: "high" }))
  api.mockResolvedValueOnce(nativeConfiguration("plan", "orbit", "high"))
  await choose(view, "mode", "plan")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "codex", workspaceId: "11", mode: "plan" }))
  expect(trigger(view).text()).toBe("Orbit High")
  view.unmount(); wrappers.splice(wrappers.indexOf(view), 1)
  const restored = render(); await trigger(restored).trigger("click"); await flushPromises()
  expect(api).toHaveBeenCalledTimes(4)
  expect(trigger(restored).text()).toBe("Orbit High")
  expect(row(restored, "mode").attributes("data-value")).toBe("plan")
})

test("reload recovers rejected draft choices using the agent's current defaults", async () => {
  agents.draftConfiguration = { provider: "codex", model: "retired-model", mode: "retired-mode" }
  const api = vi.mocked(agents.agentConfiguration).mockRejectedValueOnce(new Error("Mode is no longer available"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  api.mockResolvedValueOnce(nativeConfiguration())
  await content(view).findAll("button").find(button => button.text() === "Reload from agent")!.trigger("click"); await flushPromises()
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "codex", workspaceId: "11" }))
  expect(agents.draftConfiguration).toEqual({ provider: "codex", model: "sequoia", reasoningEffort: "medium", mode: "acceptEdits" })
})

test("switches configured providers without reusing another provider's model or accepting its pending response", async () => {
  const providers = useProvidersStore()
  providers.providers.push({ id: "work-agent", name: "Work agent", template: "acp", icon: "claude" })
  agents.draftConfiguration = { provider: "codex", model: "retired-model", reasoningEffort: "high" }
  const previous = deferredConfiguration()
  const workConfiguration = { ...configuration("work-model"), provider: { id: "work-agent", name: "Work agent" } }
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(workConfiguration).mockReturnValueOnce(previous.promise)
  const view = render()
  await trigger(view).trigger("click")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "codex", model: "retired-model", reasoningEffort: "high", workspaceId: "11" }))
  const previousProbe = api.mock.calls[0]![0].probeId
  await choose(view, "agent", "work-agent")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "work-agent", workspaceId: "11" }))
  expect(providers.selectedId).toBe("work-agent")
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(previousProbe)
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
  expect(trigger(view).text()).toBe("work-model Medium")
  await vi.waitFor(() => expect(trigger(view).find('[data-provider-icon="claude"]').exists()).toBe(true))
  previous.resolve(configuration("retired-model", "high")); await flushPromises()
  expect(agents.releaseAgentConfiguration).toHaveBeenCalledExactlyOnceWith({ provider: "codex", workspaceId: "11", probeId: previousProbe })
  expect(agents.draftConfiguration).toEqual({ provider: "work-agent", model: "work-model", reasoningEffort: "medium" })
  await choose(view, "reasoning", "high")
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ provider: "work-agent", reasoningEffort: "high", workspaceId: "11" }))
})

test("keeps confirmed choices after rejected changes and allows retry", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  const api = vi.mocked(agents.agentConfiguration)
  for (const [control, value, message] of [["model", "orbit", "Model change rejected"], ["reasoning", "high", "Effort change rejected"]]) {
    api.mockRejectedValueOnce(new Error(message))
    await choose(view, control!, value!)
    expect(row(view, "model").attributes("data-value")).toBe("sequoia")
    expect(row(view, "reasoning").attributes("data-value")).toBe("medium")
    expect(content(view).get('[role="alert"]').text()).toBe(message)
    expect(window.localStorage.getItem(storageKey)).toBe(saved)
  }
  api.mockResolvedValueOnce(configuration("orbit", "high"))
  await choose(view, "model", "orbit")
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  expect(content(view).find('[role="alert"]').exists()).toBe(false)
})

test("keyboard navigation, Escape and outside clicks preserve the draft and selection", async () => {
  const view = mount(SessionComposer, {
    attachTo: document.body,
    props: { location: { machine: { id: "1", name: "Machine", local: true, online: true, desktop: false, terminals: [], sessions: [], workspaces: [] }, workspace: { id: "11", name: "Workspace", directories: [], sessions: [], terminals: [] } } },
    global: { plugins: [i18n, pinia] },
  }); wrappers.push(view)
  await view.get("textarea").setValue("Keep this unfinished task")
  await trigger(view).trigger("click"); await flushPromises()
  ;(row(view, "agent").element as HTMLElement).focus(); await flushPromises()
  await row(view, "agent").trigger("keydown", { key: "ArrowDown" }); await flushPromises()
  expect(document.activeElement).toBe(row(view, "model").element)
  await row(view, "model").trigger("keydown", { key: "ArrowRight" }); await flushPromises()
  expect(document.activeElement).toBe(options(view)[0]!.element)
  await options(view)[0]!.trigger("keydown", { key: "ArrowDown" }); await flushPromises()
  expect(document.activeElement).toBe(options(view)[1]!.element)
  await options(view)[1]!.trigger("keydown", { key: "ArrowLeft" }); await flushPromises()
  expect(document.activeElement).toBe(row(view, "model").element)
  await row(view, "model").trigger("keydown", { key: "Escape" }); await flushPromises()
  expect(content(view).find('[data-agent-configuration-menu]').exists()).toBe(false)
  await vi.waitFor(() => expect(document.activeElement).toBe(trigger(view).element))
  await trigger(view).trigger("click")
  await new Promise(resolve => setTimeout(resolve, 0))
  await view.get("textarea").trigger("pointerdown")
  await view.get("textarea").trigger("click")
  expect(content(view).find('[data-agent-configuration-menu]').exists()).toBe(false)
  expect(view.get("textarea").element.value).toBe("Keep this unfinished task")
  expect(trigger(view).text()).toBe("Sequoia Medium")
  expect(agents.agentConfiguration).toHaveBeenCalledTimes(1)
})

test("remounting with matching saved draft choices reuses fresh compact options", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValue(configuration("orbit", "high"))
  const first = render(); await trigger(first).trigger("click"); await flushPromises()
  first.unmount(); wrappers.splice(wrappers.indexOf(first), 1)
  const second = render()
  expect(trigger(second).text()).toBe("orbit High")
  await trigger(second).trigger("click"); await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(trigger(second).text()).toBe("Orbit High")
  expect(content(second).find("[data-agent-configuration-loading]").exists()).toBe(false)
})

test("reloads after discovery errors and disables controls the agent does not support", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockRejectedValueOnce(new Error("Codex is not authenticated"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  expect(content(view).get('[role="alert"]').text()).toBe("Codex is not authenticated")
  api.mockResolvedValueOnce({ provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null })
  await content(view).findAll("button").find(button => button.text() === "Reload from agent")!.trigger("click"); await flushPromises()
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({ probeId: expect.any(String), provider: "codex", workspaceId: "11" }))
  expect(row(view, "model").text()).toBe("ModelUnavailable")
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
  expect(row(view, "mode").text()).toBe("ModeUnavailable")
  expect(row(view, "mode").attributes("data-disabled")).toBeDefined()
})

test("ignores previous workspace responses and responses after unmount", async () => {
  const stale = deferredConfiguration(); const current = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(stale.promise).mockReturnValueOnce(current.promise)
  const view = render(); await trigger(view).trigger("click"); await view.setProps({ workspaceId: "22" })
  current.resolve(configuration("orbit", "high")); await flushPromises()
  stale.resolve(configuration()); await flushPromises()
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  const afterUnmount = deferredConfiguration(); api.mockReturnValueOnce(afterUnmount.promise)
  await view.setProps({ workspaceId: "33" })
  const saved = window.localStorage.getItem(storageKey)
  view.unmount(); wrappers.splice(wrappers.indexOf(view), 1)
  afterUnmount.resolve(configuration()); await flushPromises()
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
})

test("localizes menu labels and efforts while preserving agent model names", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  vi.mocked(agents.agentConfiguration).mockResolvedValue(configuration("orbit", "high"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  expect(row(view, "model").text()).toBe("模型Orbit")
  expect(row(view, "reasoning").text()).toBe("推理强度高")
  await row(view, "reasoning").trigger("click")
  expect(options(view).map(option => option.text())).toEqual(["中", "高"])
})

test("live session settings remain independent from saved draft preferences and reflect remote updates", async () => {
  agents.draftConfiguration = { provider: "codex", model: "orbit", reasoningEffort: "high" }; await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  const read = vi.spyOn(agents, "sessionConfiguration").mockImplementation(async id => { const result = configuration(); agents.configurations[id] = result; return result })
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async (id, choices) => { const result = configuration(choices.model ?? "sequoia", choices.reasoningEffort ?? "medium"); agents.configurations[id] = result; return result })
  const view = render(); await view.setProps({ sessionId: "30" })
  expect(trigger(view).text()).toBe("Codex")
  await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledExactlyOnceWith("30")
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
  expect(configure).not.toHaveBeenCalled()
  await choose(view, "reasoning", "high")
  expect(configure).toHaveBeenLastCalledWith("30", { reasoningEffort: "high" })
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
  agents.configurations["30"] = configuration("orbit", "high"); await flushPromises()
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  await view.setProps({ disabled: true })
  expect(row(view, "model").attributes("data-disabled")).toBeDefined()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
})

test("a live Session retains its known provider name after registry removal and cannot switch providers", async () => {
  useProvidersStore().providers = []
  agents.sessions["30"] = { ...agentSnapshot().session, provider: "work-agent" }
  const current = { ...configuration(), provider: { id: "work-agent", name: "Work agent" } }
  agents.configurations["30"] = current
  vi.spyOn(agents, "sessionConfiguration").mockResolvedValue(current)
  const view = render(); await view.setProps({ sessionId: "30" })
  expect(trigger(view).text()).toBe("Sequoia Medium")
  await trigger(view).trigger("click"); await flushPromises()
  expect(row(view, "agent").text()).toBe("AgentWork agent")
  expect(row(view, "agent").attributes("data-disabled")).toBeDefined()
  expect(row(view, "agent").attributes("data-value")).toBe("work-agent")
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
})

test("changes model and mode in the same Session without replacing its Agent", async () => {
  const providers = useProvidersStore()
  providers.providers.push({ id: "other-agent", name: "Other agent", template: "acp" })
  agents.draftConfiguration = { provider: "other-agent", mode: "draft-mode" }; await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  vi.spyOn(agents, "sessionConfiguration").mockImplementation(async id => {
    const result = nativeConfiguration("auto")
    agents.configurations[id] = result
    return result
  })
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async (id, choices) => {
    const result = nativeConfiguration(choices.mode ?? "acceptEdits", "orbit")
    agents.configurations[id] = result
    return result
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  await trigger(view).trigger("click"); await flushPromises()
  expect(row(view, "agent").attributes("data-disabled")).toBeUndefined()
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
  await choose(view, "model", "orbit")
  expect(configure).toHaveBeenLastCalledWith("30", { model: "orbit" })
  // Do not reapply Auto after the new model returns Accept edits as its fallback.
  expect(row(view, "mode").attributes("data-value")).toBe("acceptEdits")
  expect(trigger(view).text()).toBe("Orbit Medium")
  await choose(view, "mode", "plan")
  expect(configure).toHaveBeenLastCalledWith("30", { mode: "plan" })
  expect(agents.sessions["30"]!.provider).toBe("codex")
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
  await view.setProps({ disabled: true })
  expect(row(view, "agent").attributes("data-disabled")).toBeDefined()
  expect(row(view, "model").attributes("data-disabled")).toBeDefined()
  expect(row(view, "mode").attributes("data-disabled")).toBeDefined()
})

test.each([
  { model: "retired-model", effort: "retired-effort", control: "model", replacement: "orbit", summary: "retired-model retired-effort", next: configuration("orbit") },
  { model: "sequoia", effort: "retired-effort", control: "reasoning", replacement: "high", summary: "Sequoia retired-effort", next: configuration("sequoia", "high") },
])("replaces an unavailable saved $control without changing draft preferences", async ({ model, effort, control, replacement, summary, next }) => {
  agents.draftConfiguration = { provider: "codex", model: "draft-model", reasoningEffort: "low" }; await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  vi.spyOn(agents, "sessionConfiguration").mockImplementation(async id => {
    const result = configuration(model, effort)
    agents.configurations[id] = result
    return result
  })
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async id => {
    agents.configurations[id] = next
    return next
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  await trigger(view).trigger("click"); await flushPromises()
  expect(trigger(view).text()).toBe(summary)
  expect(row(view, control).attributes("data-disabled")).toBeUndefined()
  await row(view, control).trigger("click")
  expect(options(view).some(option => option.attributes("aria-checked") === "true")).toBe(false)
  await content(view).get(`[role="menuitemradio"][data-value="${replacement}"]`).trigger("click"); await flushPromises()
  expect(configure).toHaveBeenCalledExactlyOnceWith("30", control === "model" ? { model: replacement } : { reasoningEffort: replacement })
  expect(row(view, control).attributes("data-value")).toBe(replacement)
  expect(trigger(view).text()).not.toContain("retired-")
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
})

test("refreshes cached choices after a failed resume without duplicating pending reads", async () => {
  agents.draftConfiguration = { provider: "codex", model: "draft-model", reasoningEffort: "low" }; await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  agents.sessions["30"] = { ...agentSnapshot().session, error: "Configured model is no longer available" }
  agents.configurations["30"] = {
    ...configuration("retired-model"),
    models: { id: "model", currentValue: "retired-model", options: [{ id: "retired-model", name: "Retired model" }] },
  }
  const fresh = deferredConfiguration()
  const read = vi.spyOn(agents, "sessionConfiguration")
    .mockImplementation(async id => agents.configurations[id]!)
    .mockImplementationOnce(async id => {
      const result = await fresh.promise
      agents.configurations[id] = result
      return result
    })
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async id => {
    const result = configuration("orbit")
    agents.configurations[id] = result
    return result
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  expect(trigger(view).text()).toBe("Retired model Medium")
  await trigger(view).trigger("click")
  expect(read).toHaveBeenCalledExactlyOnceWith("30")
  expect(row(view, "model").attributes("data-disabled")).toBeDefined()
  await trigger(view).trigger("click"); await trigger(view).trigger("click")
  expect(read).toHaveBeenCalledTimes(1)
  fresh.resolve(configuration("retired-model")); await flushPromises()
  expect(trigger(view).text()).toBe("retired-model Medium")
  await row(view, "model").trigger("click")
  expect(options(view).map(option => option.attributes("data-value"))).toEqual(["sequoia", "orbit"])
  expect(configure).not.toHaveBeenCalled()
  await content(view).get('[role="menuitemradio"][data-value="orbit"]').trigger("click"); await flushPromises()
  expect(configure).toHaveBeenCalledExactlyOnceWith("30", { model: "orbit" })
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  expect(read).toHaveBeenCalledTimes(1)
  await trigger(view).trigger("click"); await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledTimes(2)
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
})


test("reuses a draft probe for confirmed choices and gives each mounted picker its own probe", async () => {
  const api = vi.mocked(agents.agentConfiguration)
  const first = render(); await trigger(first).trigger("click"); await flushPromises()
  const probeId = api.mock.calls[0]![0].probeId
  expect(probeId).toEqual(expect.any(String))
  api.mockResolvedValueOnce(configuration("orbit"))
  await choose(first, "model", "orbit")
  api.mockResolvedValueOnce(configuration("orbit", "high"))
  await choose(first, "reasoning", "high")
  expect(api.mock.calls.slice(0, 3).map(([params]) => params.probeId)).toEqual([probeId, probeId, probeId])
  await trigger(first).trigger("click"); await flushPromises()
  const second = render(); await trigger(second).trigger("click"); await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  await choose(second, "model", "sequoia")
  expect(api).toHaveBeenCalledTimes(4)
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(probeId)
})

test("coalesces rapid model choices while keeping dependent controls and sending blocked until confirmation", async () => {
  const initial = configuration()
  initial.models!.options.push({ id: "birch", name: "Birch" })
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(initial)
  const view = mount(SessionComposer, {
    attachTo: document.body,
    props: { location: { machine: { id: "1", name: "Machine", local: true, online: true, desktop: false, terminals: [], sessions: [], workspaces: [] }, workspace: { id: "11", name: "Workspace", directories: [], sessions: [], terminals: [] } } },
    global: { plugins: [i18n, pinia] },
  }); wrappers.push(view)
  await view.get("textarea").setValue("Keep my draft")
  await trigger(view).trigger("click"); await flushPromises()
  const saved = window.localStorage.getItem(storageKey)
  const first = deferredConfiguration(); const last = deferredConfiguration()
  api.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await choose(view, "model", "orbit")
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
  expect(content(view).find("[data-model-pending]").exists()).toBe(true)
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
  expect(view.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  await choose(view, "model", "birch")
  await choose(view, "model", "sequoia")
  expect(api).toHaveBeenCalledTimes(2)
  expect(row(view, "model").attributes("data-value")).toBe("sequoia")
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
  first.resolve(configuration("orbit", "high")); await flushPromises()
  expect(api).toHaveBeenCalledTimes(3)
  expect(api.mock.calls.at(-1)![0]).toMatchObject({ model: "sequoia", probeId: api.mock.calls[0]![0].probeId })
  expect(api.mock.calls.some(([params]) => params.model === "birch")).toBe(false)
  expect(row(view, "reasoning").attributes("data-value")).toBe("medium")
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
  expect(view.get('[aria-label="Send"]').attributes("disabled")).toBeDefined()
  last.resolve(configuration("sequoia", "high")); await flushPromises()
  expect(content(view).find("[data-model-pending]").exists()).toBe(false)
  expect(agents.draftConfiguration.reasoningEffort).toBe("high")
  expect(view.get('[aria-label="Send"]').attributes("disabled")).toBeUndefined()
  expect(view.get("textarea").element.value).toBe("Keep my draft")
})

test("restarts the latest queued model after an obsolete change fails", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const api = vi.mocked(agents.agentConfiguration)
  const first = deferredConfiguration(); const last = deferredConfiguration()
  api.mockReturnValueOnce(first.promise).mockReturnValueOnce(last.promise)
  await choose(view, "model", "orbit")
  await choose(view, "model", "sequoia")
  const previousProbe = api.mock.calls.at(-1)![0].probeId
  first.reject(new Error("Obsolete model failed")); await flushPromises()
  expect(api.mock.calls.at(-1)![0]).toMatchObject({ model: "sequoia" })
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(previousProbe)
  expect(agents.releaseAgentConfiguration).toHaveBeenCalledWith({ provider: "codex", workspaceId: "11", probeId: previousProbe })
  expect(content(view).find('[role="alert"]').exists()).toBe(false)
  expect(content(view).find("[data-model-pending]").exists()).toBe(true)
  last.resolve(configuration()); await flushPromises()
  expect(content(view).find('[role="status"]').exists()).toBe(false)
})

test("a failed latest model restores the confirmed selection and a retry starts a fresh probe", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const api = vi.mocked(agents.agentConfiguration)
  const previousProbe = api.mock.calls[0]![0].probeId
  const saved = window.localStorage.getItem(storageKey)
  const pending = deferredConfiguration(); api.mockReturnValueOnce(pending.promise)
  await choose(view, "model", "orbit")
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  pending.reject(new Error("Model unavailable")); await flushPromises()
  expect(row(view, "model").attributes("data-value")).toBe("sequoia")
  expect(content(view).find("[data-model-pending]").exists()).toBe(false)
  expect(content(view).get('[role="alert"]').text()).toBe("Model unavailable")
  expect(window.localStorage.getItem(storageKey)).toBe(saved)
  api.mockResolvedValueOnce(configuration("orbit"))
  await choose(view, "model", "orbit")
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(previousProbe)
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
})

test("releases a switched workspace probe after its pending read and releases the new probe on unmount", async () => {
  const pending = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(pending.promise)
  const view = render(); await trigger(view).trigger("click")
  const first = api.mock.calls[0]![0].probeId
  await view.setProps({ workspaceId: "22" }); await flushPromises()
  const second = api.mock.calls.at(-1)![0].probeId
  expect(second).not.toBe(first)
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
  pending.resolve(configuration("old-model")); await flushPromises()
  expect(agents.releaseAgentConfiguration).toHaveBeenCalledExactlyOnceWith({ provider: "codex", workspaceId: "11", probeId: first })
  expect(row(view, "model").attributes("data-value")).toBe("sequoia")
  view.unmount(); wrappers.splice(wrappers.indexOf(view), 1); await flushPromises()
  expect(agents.releaseAgentConfiguration).toHaveBeenLastCalledWith({ provider: "codex", workspaceId: "22", probeId: second })
})

test("ordinary metadata notifications preserve a draft probe and changed settings revisions invalidate it", async () => {
  const snapshot = await platformClient.providers.list()
  const list = vi.spyOn(platformClient.providers, "list").mockResolvedValue({ ...snapshot, revision: "registry-1" })
  const api = vi.mocked(agents.agentConfiguration)
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const first = api.mock.calls[0]![0].probeId
  providersChanged(); await flushPromises()
  providersChanged(); await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
  api.mockResolvedValueOnce(configuration("orbit", "high"))
  list.mockResolvedValue({ ...snapshot, revision: "registry-2" })
  providersChanged(); await flushPromises()
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(first)
  expect(agents.releaseAgentConfiguration).toHaveBeenCalledExactlyOnceWith({ provider: "codex", workspaceId: "11", probeId: first })
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  view.unmount(); wrappers.splice(wrappers.indexOf(view), 1)
  list.mockResolvedValue({ ...snapshot, revision: "registry-3" })
  providersChanged(); await flushPromises()
  expect(api).toHaveBeenCalledTimes(2)
})

test("reload discovers defaults with a new probe and no rejected choices", async () => {
  agents.draftConfiguration = { provider: "codex", model: "retired-model", reasoningEffort: "high" }
  const api = vi.mocked(agents.agentConfiguration).mockRejectedValueOnce(new Error("Model unavailable"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const first = api.mock.calls[0]![0].probeId
  await content(view).findAll("button").find(button => button.text() === "Reload from agent")!.trigger("click"); await flushPromises()
  expect(api.mock.calls.at(-1)![0]).toEqual({ provider: "codex", workspaceId: "11", probeId: expect.any(String), cache: true, includeMatrix: false, refresh: true })
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(first)
})


test("effort changes keep all dependent controls disabled and do not announce a pending model", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const pending = deferredConfiguration()
  vi.mocked(agents.agentConfiguration).mockReturnValueOnce(pending.promise)
  await choose(view, "reasoning", "high")
  expect(view.emitted("loading")?.at(-1)).toEqual([true])
  expect(row(view, "model").attributes("data-disabled")).toBeDefined()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeDefined()
  expect(content(view).find("[data-model-pending]").exists()).toBe(false)
  pending.resolve(configuration("sequoia", "high")); await flushPromises()
  expect(view.emitted("loading")?.at(-1)).toEqual([false])
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
})

test("moving from a draft to a live Session releases the draft probe", async () => {
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const probeId = vi.mocked(agents.agentConfiguration).mock.calls[0]![0].probeId
  vi.spyOn(agents, "sessionConfiguration").mockImplementation(async id => {
    agents.configurations[id] = configuration()
    return agents.configurations[id]!
  })
  await view.setProps({ sessionId: "30" }); await flushPromises()
  expect(agents.releaseAgentConfiguration).toHaveBeenCalledExactlyOnceWith({ provider: "codex", workspaceId: "11", probeId })
  expect(agents.sessionConfiguration).toHaveBeenCalledExactlyOnceWith("30")
  expect(agents.agentConfiguration).toHaveBeenCalledTimes(1)
})

test("the first registry revision does not interrupt an already-open draft probe", async () => {
  const providers = useProvidersStore()
  providers.revision = undefined
  const pending = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(pending.promise)
  const view = render(); await trigger(view).trigger("click")
  providers.revision = "registry-first"; await flushPromises()
  expect(api).toHaveBeenCalledTimes(1)
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
  pending.resolve(configuration()); await flushPromises()
  expect(row(view, "model").attributes("data-value")).toBe("sequoia")
})

test("completion discovery waits for and reuses the model selector's draft probe", async () => {
  const pending = deferredConfiguration()
  const catalog = { ...configuration(), commands: [{ name: "compact", description: "Compact context" }], skills: [] }
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(pending.promise).mockResolvedValueOnce(catalog)
  const view = render()
  await trigger(view).trigger("click")
  const probeId = api.mock.calls[0]![0].probeId
  const discovery = view.vm.discover()
  expect(api).toHaveBeenCalledTimes(1)
  pending.resolve(configuration())
  await discovery
  expect(api).toHaveBeenCalledTimes(2)
  expect(api.mock.calls[1]![0]).toMatchObject({ provider: "codex", workspaceId: "11", probeId, composer: true })
  expect(view.emitted("configuration")?.at(-1)).toEqual([catalog])
})

test("live completion discovery uses its existing Session and requests composer metadata", async () => {
  const read = vi.spyOn(agents, "sessionConfiguration").mockResolvedValue(configuration())
  const view = mount(AgentConfigurationSelector, { props: { workspaceId: "11", sessionId: "30" }, global: { plugins: [i18n, pinia] } })
  wrappers.push(view)
  await view.vm.discover()
  expect(read).toHaveBeenCalledExactlyOnceWith("30", true)
  expect(agents.agentConfiguration).not.toHaveBeenCalled()
})

test("switching a live Session's Agent requires confirmation and warns about lost context", async () => {
  const providers = useProvidersStore()
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex" },
    { id: "claude", name: "Claude", template: "claude-code" },
  ]
  vi.spyOn(agents, "sessionConfiguration").mockResolvedValue(configuration())
  const switchAgent = vi.spyOn(agents, "switchAgent").mockResolvedValue()
  const view = mount(AgentConfigurationSelector, { props: { workspaceId: "11", sessionId: "30" }, attachTo: document.body, global: { plugins: [i18n, pinia] } })
  wrappers.push(view)
  await trigger(view).trigger("click"); await flushPromises()
  expect(row(view, "agent").attributes("data-disabled")).toBeUndefined()
  await row(view, "agent").trigger("click")
  await content(view).get('[role="menuitemradio"][data-value="claude"]').trigger("click")
  await flushPromises()
  expect(switchAgent).not.toHaveBeenCalled()
  const dialog = new DOMWrapper(document.body).get('[role="dialog"]')
  expect(dialog.text()).toContain(i18n.global.t("composer.switchAgent.title"))
  expect(dialog.text()).toContain(i18n.global.t("composer.switchAgent.description", { from: "Codex", to: "Claude" }))
  await dialog.findAll("button").find(button => button.text() === i18n.global.t("composer.switchAgent.confirm"))!.trigger("click")
  await flushPromises()
  expect(switchAgent).toHaveBeenCalledExactlyOnceWith("30", "claude")
})

test("explicit draft edits carry confirmed restoration choices separately from their delta", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(nativeConfiguration("auto", "orbit", "high"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  expect(api.mock.calls[0]![0].restore).toBeUndefined()
  const probeId = api.mock.calls[0]![0].probeId
  api.mockResolvedValueOnce(nativeConfiguration("acceptEdits", "sequoia", "medium"))
  await choose(view, "model", "sequoia")
  expect(api).toHaveBeenLastCalledWith({ provider: "codex", workspaceId: "11", probeId, model: "sequoia", cache: true, includeMatrix: false, restore: { model: "orbit", reasoningEffort: "high", mode: "auto" } })
  api.mockResolvedValueOnce(nativeConfiguration("acceptEdits", "sequoia", "high"))
  await choose(view, "reasoning", "high")
  expect(api).toHaveBeenLastCalledWith({ provider: "codex", workspaceId: "11", probeId, reasoningEffort: "high", cache: true, includeMatrix: false, restore: { model: "sequoia", reasoningEffort: "medium", mode: "acceptEdits" } })
  await view.setProps({ workspaceId: "22" }); await flushPromises()
  expect(api.mock.calls.at(-1)![0].restore).toBeUndefined()
  expect(api.mock.calls.at(-1)![0].probeId).not.toBe(probeId)
})

test("reload after a rejected edit omits the previous confirmed restoration choices", async () => {
  const api = vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(nativeConfiguration("auto", "orbit", "high"))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  api.mockRejectedValueOnce(new Error("Mode unavailable"))
  await choose(view, "mode", "plan")
  expect(api.mock.calls.at(-1)![0].restore).toEqual({ model: "orbit", reasoningEffort: "high", mode: "auto" })
  await content(view).findAll("button").find(button => button.text() === "Reload from agent")!.trigger("click"); await flushPromises()
  expect(api.mock.calls.at(-1)![0]).toEqual({ provider: "codex", workspaceId: "11", probeId: expect.any(String), cache: true, includeMatrix: false, refresh: true })
})

test("places initial loading status at the top of the bottom-anchored menu", async () => {
  const loaded = deferredConfiguration()
  vi.mocked(agents.agentConfiguration).mockReturnValueOnce(loaded.promise)
  const view = render()
  await trigger(view).trigger("click"); await flushPromises()
  const menu = content(view).get("[data-agent-configuration-menu]")
  const loadingEl = menu.get("[data-agent-configuration-loading]").element
  const firstControlEl = menu.get('[data-agent-control="agent"]').element
  expect(Boolean(loadingEl.compareDocumentPosition(firstControlEl) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true)
  loaded.resolve(configuration()); await flushPromises()
  expect(menu.find("[data-agent-configuration-loading]").exists()).toBe(false)
})

test("refreshes healthy existing Sessions silently without showing loading or disabling known controls", async () => {
  agents.configurations["30"] = configuration("sequoia", "medium")
  const fresh = deferredConfiguration()
  const read = vi.spyOn(agents, "sessionConfiguration").mockImplementationOnce(async id => {
    const result = await fresh.promise
    agents.configurations[id] = result
    return result
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledExactlyOnceWith("30")
  expect(content(view).find("[data-agent-configuration-loading]").exists()).toBe(false)
  expect(row(view, "model").attributes("data-disabled")).toBeUndefined()
  expect(row(view, "reasoning").attributes("data-disabled")).toBeUndefined()
  // Closing and reopening while the silent refresh is in flight does not duplicate reads.
  await trigger(view).trigger("click"); await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledTimes(1)
  fresh.resolve(configuration("orbit", "high")); await flushPromises()
  expect(row(view, "model").attributes("data-value")).toBe("orbit")
  expect(row(view, "reasoning").attributes("data-value")).toBe("high")
})

test("superseding an in-flight silent refresh with an explicit change does not block later refreshes", async () => {
  agents.configurations["30"] = configuration("sequoia", "medium")
  const firstRefresh = deferredConfiguration()
  const secondRefresh = deferredConfiguration()
  const read = vi.spyOn(agents, "sessionConfiguration")
    .mockImplementationOnce(async id => {
      const result = await firstRefresh.promise
      agents.configurations[id] = result
      return result
    })
    .mockImplementationOnce(async id => {
      const result = await secondRefresh.promise
      agents.configurations[id] = result
      return result
    })
  const configure = vi.spyOn(agents, "configureSession").mockImplementation(async id => {
    const result = configuration("orbit", "medium")
    agents.configurations[id] = result
    return result
  })
  const view = render(); await view.setProps({ sessionId: "30" })
  await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledTimes(1)

  // Make an explicit model change before the silent refresh settles.
  await choose(view, "model", "orbit")
  expect(configure).toHaveBeenCalledExactlyOnceWith("30", { model: "orbit" })
  firstRefresh.resolve(configuration("sequoia", "medium")); await flushPromises()

  // Reopening the menu must still trigger a new silent refresh.
  await trigger(view).trigger("click"); await trigger(view).trigger("click"); await flushPromises()
  expect(read).toHaveBeenCalledTimes(2)
  secondRefresh.resolve(configuration("orbit", "high")); await flushPromises()
  expect(row(view, "reasoning").attributes("data-value")).toBe("high")
})

test("prefetches View usage in parallel on menu open and caches quota across reopens", async () => {
  const providers = useProvidersStore()
  providers.providers = [
    { id: "cursor", name: "Cursor", template: "cursor" },
    { id: "codex", name: "Codex", template: "codex" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
  ]
  providers.selectedId = "cursor"
  const quota = [
    { id: "gemini-weekly", label: "Weekly Limit Remaining", group: "Gemini Models", remaining: 0.32, resetsAt: "2026-11-14T05:07:24Z" },
    { id: "gemini-5h", label: "Five Hour Limit Remaining", group: "Gemini Models", remaining: 0.95 },
  ]
  const usageApi = vi.mocked(agents.agentUsage).mockResolvedValue(quota)

  const view = render()
  await trigger(view).trigger("click"); await flushPromises()
  expect(content(view).find("[data-agent-view-usage]").exists()).toBe(false)
  expect(usageApi).not.toHaveBeenCalled()

  providers.selectedId = "codex"
  await flushPromises()
  expect(content(view).find("[data-agent-view-usage]").exists()).toBe(true)
  expect(usageApi).toHaveBeenCalledWith("codex")

  providers.selectedId = "agy"
  await flushPromises()
  const usageRow = content(view).get("[data-agent-view-usage]")
  expect(usageRow.text()).toContain("View usage")
  // Usage for agy is prefetched immediately while the dropdown is open, before hovering View usage.
  expect(usageApi).toHaveBeenCalledWith("agy")
  const callsBeforeOpen = usageApi.mock.calls.filter(([id]) => id === "agy").length
  expect(callsBeforeOpen).toBe(1)

  await usageRow.trigger("click"); await flushPromises()
  // Opening View usage reuses the prefetched result without making a second request.
  expect(usageApi.mock.calls.filter(([id]) => id === "agy")).toHaveLength(1)
  const menu = content(view).get("[data-agent-usage-menu]")
  expect(menu.text()).toContain("Gemini Models")
  expect(menu.text()).toContain("Weekly Limit Remaining")
  expect(menu.text()).toContain("32%")
  expect(menu.text()).toContain("Five Hour Limit Remaining")
  expect(menu.text()).toContain("95%")
  expect(menu.findAll("[data-agent-quota-item]")).toHaveLength(2)
})

test("useAgentSessionsStore caches and deduplicates agentUsage until provider revision changes", async () => {
  vi.mocked(agents.agentUsage).mockRestore()
  const quota = [{ id: "5h", label: "Five Hour", remaining: 0.8 }]
  const refreshed = [{ id: "5h", label: "Five Hour", remaining: 0.75 }]
  let resolveCall!: (value: unknown) => void
  vi.spyOn(AgentClient.prototype, "connect").mockResolvedValue(undefined)
  const rpc = vi.spyOn(AgentClient.prototype, "call")
    .mockImplementation(async method => {
      if (method === "initialize") return {}
      if (method === "_deskfleet/session/list") return []
      if (method === "_deskfleet/agent/usage") {
        if (!resolveCall) return new Promise(done => { resolveCall = done })
        return refreshed
      }
      return undefined
    })

  const first = agents.agentUsage("codex")
  const second = agents.agentUsage("codex")
  await flushPromises()
  const usageCalls = () => rpc.mock.calls.filter(([method]) => method === "_deskfleet/agent/usage")
  expect(usageCalls()).toHaveLength(1)
  expect(usageCalls()[0]).toEqual(["_deskfleet/agent/usage", { provider: "codex" }])

  resolveCall(quota)
  expect(await Promise.all([first, second])).toEqual([quota, quota])
  expect(agents.cachedAgentUsage("codex")).toEqual(quota)
  expect(await agents.agentUsage("codex")).toEqual(quota)
  expect(usageCalls()).toHaveLength(1)

  // Explicit force refresh bypasses the warm cache.
  expect(await agents.agentUsage("codex", { force: true })).toEqual(refreshed)
  expect(usageCalls()).toHaveLength(2)
  expect(agents.cachedAgentUsage("codex")).toEqual(refreshed)

  // Changing providers.revision invalidates the cached usage snapshot.
  useProvidersStore().revision = "registry-2"
  await flushPromises()
  expect(agents.cachedAgentUsage("codex")).toBeNull()
})

test("skips releasing a draft probe after a machine-unreachable configuration failure", async () => {
  const gatewayTimeout = () => new HttpError(504, "Gateway Timeout", undefined, undefined,
    requestDiagnostics(undefined, { method: "POST", path: "/api/teams/team-1/machines/m1/rpc", body: { method: "_deskfleet/agent/configuration" }, elapsedMs: 55_300, kind: "http", phase: "response_body", status: 504 }))
  const first = deferredConfiguration()
  const api = vi.mocked(agents.agentConfiguration).mockReturnValueOnce(first.promise)
  const view = render()
  await trigger(view).trigger("click")
  first.reject(gatewayTimeout())
  await flushPromises()
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
  expect(content(view).get('[role="alert"]').text()).toBe("Gateway Timeout")

  // Unmounting while a second unreachable probe is still pending also skips release once it rejects.
  const second = deferredConfiguration()
  api.mockReturnValueOnce(second.promise)
  await content(view).findAll("button").find(button => button.text() === "Reload from agent")!.trigger("click")
  view.unmount()
  wrappers.splice(wrappers.indexOf(view), 1)
  second.reject(gatewayTimeout())
  await flushPromises()
  expect(agents.releaseAgentConfiguration).not.toHaveBeenCalled()
})

test("offers provider login and re-login in the configuration menu and its error state", async () => {
  const snapshot = {
    revision: "test-settings",
    shellEnvironmentDefault: true,
    templates: [],
    providers: [{ id: "codex", template: "codex" as const, name: "Codex", env: {} }],
  }
  const list = vi.spyOn(platformClient.providers, "list").mockResolvedValue(snapshot)
  const probe = vi.spyOn(platformClient.providers, "probe").mockResolvedValue({ status: "found", auth: "unauthenticated", installable: true, loginAvailable: true })
  const view = render(); await trigger(view).trigger("click")
  await vi.waitFor(() => expect(content(view).get("[data-agent-login]").text()).toBe("Log in"))
  expect(list).toHaveBeenCalled()
  view.unmount(); wrappers.splice(wrappers.indexOf(view), 1)

  probe.mockResolvedValue({ status: "found", auth: "authenticated", installable: true, loginAvailable: true })
  vi.mocked(agents.agentConfiguration).mockRejectedValueOnce(new Error("Codex is not authenticated"))
  const errored = render("22"); await trigger(errored).trigger("click")
  await vi.waitFor(() => expect(content(errored).get("[data-agent-login-error]").text()).toBe("Re-login"))
  await content(errored).get("[data-agent-login-error]").trigger("click")
  await flushPromises()
  expect(probe).toHaveBeenCalled()
  await vi.waitFor(() => expect(document.body.querySelector("[data-provider-login-dialog]")).not.toBeNull())
})

test("compact pointers open configuration in a bottom sheet with native selects", async () => {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("pointer: coarse") || query.includes("max-width"), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
  const view = render(); await trigger(view).trigger("click"); await flushPromises()
  const panel = content(view).get(".bottom-sheet")
  expect(panel.find("[data-agent-configuration-menu]").exists()).toBe(true)
  vi.mocked(agents.agentConfiguration).mockResolvedValueOnce(configuration("orbit"))
  const model = panel.get<HTMLSelectElement>('[data-agent-control="model"]')
  model.element.value = "orbit"
  model.element.dispatchEvent(new Event("change", { bubbles: true }))
  await flushPromises()
  expect(agents.draftConfiguration.model).toBe("orbit")
  vi.unstubAllGlobals()
})
