import type { SuperAgentApi } from "@deskfleet/client/desktop-api"
import { mockSuperAgentApi } from "../../test/super-agent.ts"
import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import { getClient } from "@deskfleet/client/platform"
import type { SuperSnapshot, SuperTicket } from "@deskfleet/protocol/super-agent"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import { AgentClient } from "../../services/agent-client.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import { agentSnapshot } from "../../test/agent.ts"
import WorkspaceAgentView from "../../views/WorkspaceAgentView.vue"
import AgentConfigurationSelector from "./AgentConfigurationSelector.vue"

const wrappers: VueWrapper[] = []
const piniaInstances: ReturnType<typeof createPinia>[] = []

const ticket = (id: string, extra: Partial<SuperTicket> = {}): SuperTicket => ({
  id,
  title: id,
  scope: id,
  summary: "",
  provider: "codex",
  status: "working",
  updatedAt: "now",
  ...extra,
})

const room = (extra: Partial<SuperSnapshot> = {}): SuperSnapshot => ({
  workspaceId: "A",
  provider: "codex",
  tickets: [],
  messages: [],
  ...extra,
})

async function mountSuperAgent(initial: SuperSnapshot, options: { pinia?: ReturnType<typeof createPinia>; ios?: boolean } = {}) {
  const pinia = options.pinia ?? createPinia()
  if (!piniaInstances.includes(pinia)) piniaInstances.push(pinia)
  const api: SuperAgentApi = mockSuperAgentApi({
    snapshot: vi.fn(async () => initial),
    send: vi.fn(async () => initial),
    settings: vi.fn(async () => initial),
    correct: vi.fn(async () => initial),
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "new-session", component: {} },
      { path: "/workspaces/:workspaceId/agent", name: "workspace-agent", component: {} },
      { path: "/sessions/:sessionId", name: "session", component: {} },
      { path: "/settings/agents", name: "settings-agents", component: {} },
    ],
  })
  await router.push(initial.workspaceId ? { name: "workspace-agent", params: { workspaceId: initial.workspaceId } } : "/")
  const wrapper = mount(WorkspaceAgentView, {
    props: { api, workspaceId: initial.workspaceId },
    attachTo: document.body,
    global: {
      plugins: [pinia, i18n, router],
      provide: {
        ...(options.ios && { [platformClientKey as symbol]: { ...getClient(), platform: "web", mobile: true, remoteWorkspaceAgent: true } }),
      },
      stubs: {
        PaneHeader: { template: '<header><slot/><slot name="actions"/></header>' },
        AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
      },
    },
  })
  wrappers.push(wrapper)
  await flushPromises()
  return { wrapper, pinia, api }
}

function quotaSnapshot(root: Pick<DOMWrapper<Element>, "findAll">) {
  return root.findAll("[data-agent-quota-item]").map(item => ({
    id: item.attributes("data-quota-id"),
    text: item.text(),
    valueNow: item.get('[role="progressbar"]').attributes("aria-valuenow"),
    tone: item.get(".ui-meter-fill").classes().find(name => name.startsWith("bg-ui-")),
  }))
}

afterEach(() => {
  for (const wrapper of wrappers.splice(0)) wrapper.unmount()
  for (const pinia of piniaInstances.splice(0)) disposePinia(pinia)
  vi.useRealTimers()
  vi.restoreAllMocks()
  i18n.global.locale.value = "en-US"
})

test("same provider in both roles renders two labeled role cards while sharing one deduplicated cache read with execution sessions", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const pinia = createPinia()
  piniaInstances.push(pinia)
  const quota: AgentQuotaItem[] = [
    { id: "gemini-weekly", label: "Weekly Limit Remaining", group: "Gemini Models", remaining: 0.32, resetsAt: "2026-11-14T05:07:24Z" },
    { id: "gemini-5h", label: "Five Hour Limit Remaining", group: "Gemini Models", remaining: 0.95 },
    { id: "critical", label: "Burst limit", remaining: 0.04 },
    { id: "warn", label: "Daily limit", remaining: 0.15 },
  ]
  vi.spyOn(AgentClient.prototype, "connect").mockResolvedValue(undefined)
  const rpc = vi.spyOn(AgentClient.prototype, "call").mockImplementation(async (method, params) => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/agent/usage") {
      expect(params).toEqual({ provider: "agy" })
      return quota
    }
    if (method === "_deskfleet/agent/configuration" || method === "_deskfleet/session/configuration") {
      return { provider: { id: "agy", name: "Antigravity" }, models: null, reasoningEfforts: null, modes: null }
    }
    return undefined
  })

  const { wrapper: saView } = await mountSuperAgent(
    room({
      coordinator: "agy",
      provider: "agy",
      coordinatorProviders: [{ id: "agy", name: "Antigravity" }],
      workerProviders: [{ id: "agy", name: "Antigravity" }],
      coordinatorUsage: { used: 300, size: 1000 },
    }),
    { pinia },
  )
  const providers = useProvidersStore(pinia)
  providers.providers = [{ id: "agy", name: "Antigravity", template: "antigravity" }]
  providers.selectedId = "agy"
  providers.ready = providers.loaded = true
  providers.revision = "rev-1"
  const agents = useAgentSessionsStore(pinia)
  const openSession = vi.spyOn(agents, "open")
  agents.sessions["30"] = { ...agentSnapshot().session, provider: "agy" }
  await flushPromises()

  // Existing coordinator context usage remains intact alongside provider quota entry.
  expect(saView.get("[data-coordinator-usage]").text()).toContain("30%")

  // Open SA session model menu -> View usage.
  await saView.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  const saUsageTrigger = body.get("[data-agent-view-usage]")
  expect(saUsageTrigger.text()).toContain("查看用量")
  expect(saUsageTrigger.get("[data-agent-usage-summary]").text()).toBe("Antigravity · Antigravity")
  await saUsageTrigger.trigger("click")
  await flushPromises()

  const saMenu = body.get("[data-agent-usage-menu]")
  const cards = saMenu.findAll("[data-agent-usage-role]")
  expect(cards.map(card => card.attributes("data-agent-usage-role"))).toEqual(["coordinator", "executor"])
  expect(cards.map(card => card.attributes("data-agent-usage-provider"))).toEqual(["agy", "agy"])

  const [coordinatorCard, executorCard] = cards as [DOMWrapper<Element>, DOMWrapper<Element>]
  expect(coordinatorCard.get("[data-agent-usage-attribution]").text()).toBe("调度模型")
  expect(coordinatorCard.get("[data-agent-usage-owner]").text()).toContain("Antigravity")
  expect(executorCard.get("[data-agent-usage-attribution]").text()).toBe("执行模型")
  expect(executorCard.get("[data-agent-usage-owner]").text()).toContain("Antigravity")

  // Progress bar accessible names stay disambiguated across the two role cards.
  expect(coordinatorCard.get('[role="progressbar"]').attributes("aria-label")).toBe("调度模型 · Antigravity · Weekly Limit Remaining")
  expect(executorCard.get('[role="progressbar"]').attributes("aria-label")).toBe("执行模型 · Antigravity · Weekly Limit Remaining")

  const coordinatorSnapshot = quotaSnapshot(coordinatorCard)
  const executorSnapshot = quotaSnapshot(executorCard)
  expect(coordinatorSnapshot).toHaveLength(4)
  expect(executorSnapshot).toEqual(coordinatorSnapshot)
  expect(coordinatorSnapshot.map(item => [item.id, item.valueNow, item.tone])).toEqual([
    ["gemini-weekly", "32", "bg-ui-accent"],
    ["gemini-5h", "95", "bg-ui-accent"],
    ["critical", "4", "bg-ui-danger"],
    ["warn", "15", "bg-ui-warning"],
  ])
  expect(openSession).not.toHaveBeenCalled()

  // Close SA menu before opening the execution session selector on the same store.
  await saView.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()

  const workerSelector = mount(AgentConfigurationSelector, {
    attachTo: document.body,
    props: { workspaceId: "A", sessionId: "30" },
    global: { plugins: [i18n, pinia] },
  })
  wrappers.push(workerSelector)
  await workerSelector.get("[data-agent-configuration-trigger]").trigger("click")
  await flushPromises()
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const workerMenu = body.get("[data-agent-usage-menu]")
  expect(quotaSnapshot(workerMenu)).toEqual(coordinatorSnapshot)
  expect(workerMenu.text()).toContain("Gemini Models")

  // Both SA cards and the execution session read through the shared store cache: one RPC total.
  expect(rpc.mock.calls.filter(([method]) => method === "_deskfleet/agent/usage")).toHaveLength(1)
})

test.each(["empty", "failed"] as const)(
  "figure 2 regression: DeepSeek Harness coordinator + Claude Code executor (%s) ignores active Antigravity ticket",
  async claudeOutcome => {
    i18n.global.locale.value = "zh-cmn-Hans-CN"
    const { wrapper, pinia } = await mountSuperAgent(room({
      coordinator: "dsh",
      provider: "claude-code",
      coordinatorProviders: [
        { id: "dsh", name: "DeepSeek Harness" },
        { id: "claude-code", name: "Claude Code" },
        { id: "agy", name: "Antigravity" },
      ],
      workerProviders: [
        { id: "dsh", name: "DeepSeek Harness" },
        { id: "claude-code", name: "Claude Code" },
        { id: "agy", name: "Antigravity" },
      ],
      tickets: [
        ticket("Migrate auth", { provider: "agy", sessionId: "s-agy" }),
      ],
    }))
    const providers = useProvidersStore(pinia)
    providers.providers = [
      { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
      { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude" },
      { id: "agy", name: "Antigravity", template: "antigravity" },
    ]
    providers.ready = providers.loaded = true

    const agents = useAgentSessionsStore(pinia)
    agents.sessions["s-agy"] = { ...agentSnapshot().session, id: "s-agy", provider: "agy" }
    const usageSpy = vi.spyOn(agents, "agentUsage").mockImplementation(async id => {
      if (id === "claude-code") {
        if (claudeOutcome === "failed") throw new Error("Claude usage unavailable")
        return []
      }
      return [{ id: "gemini-5h", label: "Five Hour Limit Remaining", remaining: 0.9 }]
    })
    await flushPromises()

    await wrapper.get("[data-project-model-trigger]").trigger("click")
    await flushPromises()
    const body = new DOMWrapper(document.body)
    const usageTrigger = body.get("[data-agent-view-usage]")
    expect(usageTrigger.text()).toContain("查看用量")
    expect(usageTrigger.get("[data-agent-usage-summary]").text()).toBe("DeepSeek Harness · Claude Code")
    expect(usageTrigger.text()).not.toContain("Antigravity")

    await usageTrigger.trigger("click")
    await flushPromises()

    const menu = body.get("[data-agent-usage-menu]")
    const cards = menu.findAll("[data-agent-usage-role]")
    expect(cards.map(card => card.attributes("data-agent-usage-role"))).toEqual(["coordinator", "executor"])
    expect(cards.map(card => card.attributes("data-agent-usage-provider"))).toEqual(["dsh", "claude-code"])

    const [coordinatorCard, executorCard] = cards as [DOMWrapper<Element>, DOMWrapper<Element>]
    expect(coordinatorCard.get("[data-agent-usage-attribution]").text()).toBe("调度模型")
    expect(coordinatorCard.get("[data-agent-usage-owner]").text()).toContain("DeepSeek Harness")
    expect(coordinatorCard.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
    expect(coordinatorCard.find("[data-agent-quota-item]").exists()).toBe(false)
    expect(coordinatorCard.find('[role="alert"]').exists()).toBe(false)
    expect(coordinatorCard.text()).not.toContain("0%")

    expect(executorCard.get("[data-agent-usage-attribution]").text()).toBe("执行模型")
    expect(executorCard.get("[data-agent-usage-owner]").text()).toContain("Claude Code")
    expect(executorCard.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
    expect(executorCard.find("[data-agent-quota-item]").exists()).toBe(false)
    expect(executorCard.find('[role="alert"]').exists()).toBe(false)
    expect(executorCard.text()).not.toContain("0%")

    expect(menu.text()).not.toContain("Antigravity")
    expect(menu.text()).not.toContain("Migrate auth")

    // Only Claude Code is queried; unsupported DeepSeek Harness and ticket-only Antigravity are never queried.
    expect(new Set(usageSpy.mock.calls.map(([id]) => id))).toEqual(new Set(["claude-code"]))
  },
)

test("shows actual quota on one card while showing unified unavailable state on an unsupported second card", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { wrapper, pinia } = await mountSuperAgent(room({
    coordinator: "codex",
    provider: "dsh",
    coordinatorProviders: [{ id: "codex", name: "Codex" }, { id: "dsh", name: "DeepSeek Harness" }],
    workerProviders: [{ id: "codex", name: "Codex" }, { id: "dsh", name: "DeepSeek Harness" }, { id: "agy", name: "Antigravity" }],
    tickets: [ticket("Other task", { provider: "agy", sessionId: "s-agy" })],
  }))
  const providers = useProvidersStore(pinia)
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex", icon: "openai" },
    { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true

  const agents = useAgentSessionsStore(pinia)
  const usageSpy = vi.spyOn(agents, "agentUsage").mockImplementation(async id => {
    if (id === "codex") return [{ id: "5h", label: "5-hour limit", remaining: 0.8 }]
    return [{ id: "weekly", label: "Weekly Limit Remaining", remaining: 0.6 }]
  })
  await flushPromises()

  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  expect(body.get("[data-agent-usage-summary]").text()).toBe("Codex · DeepSeek Harness")

  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const cards = body.get("[data-agent-usage-menu]").findAll("[data-agent-usage-role]")
  expect(cards.map(card => card.attributes("data-agent-usage-role"))).toEqual(["coordinator", "executor"])
  expect(cards[0]!.text()).toContain("调度模型")
  expect(cards[0]!.text()).toContain("Codex")
  expect(cards[0]!.text()).toContain("80%")

  expect(cards[1]!.text()).toContain("执行模型")
  expect(cards[1]!.text()).toContain("DeepSeek Harness")
  expect(cards[1]!.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
  expect(cards[1]!.find("[data-agent-quota-item]").exists()).toBe(false)
  expect(cards[1]!.text()).not.toContain("0%")

  expect(usageSpy.mock.calls.map(([id]) => id)).toEqual(["codex"])
})

test("renders unified unavailable state on read failure or empty quota without affecting the other card, and retries on reopen", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { wrapper, pinia } = await mountSuperAgent(room({
    coordinator: "codex",
    provider: "agy",
    coordinatorProviders: [{ id: "codex", name: "Codex" }, { id: "agy", name: "Antigravity" }],
    workerProviders: [{ id: "codex", name: "Codex" }, { id: "agy", name: "Antigravity" }],
  }))
  const providers = useProvidersStore(pinia)
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true

  const agents = useAgentSessionsStore(pinia)
  let codexAttempts = 0
  vi.spyOn(agents, "agentUsage").mockImplementation(async id => {
    if (id === "codex") {
      codexAttempts++
      if (codexAttempts <= 2) throw new Error("Codex CLI timed out")
      return [{ id: "5h", label: "5-hour limit", remaining: 0.55 }]
    }
    return [{ id: "weekly", label: "Weekly Limit Remaining", remaining: 0.7 }]
  })
  await flushPromises()

  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const menu = body.get("[data-agent-usage-menu]")
  const codexCard = menu.get('[data-agent-usage-role="coordinator"]')
  const agyCard = menu.get('[data-agent-usage-role="executor"]')

  expect(codexCard.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
  expect(codexCard.find('[role="alert"]').exists()).toBe(false)
  expect(codexCard.find("[data-agent-quota-item]").exists()).toBe(false)
  expect(codexCard.text()).not.toContain("0%")
  expect(codexCard.text()).not.toContain("Codex CLI timed out")

  expect(agyCard.text()).toContain("70%")

  // Closing and reopening the model menu + View usage retries the failed coordinator provider once it recovers.
  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  expect(body.get('[data-agent-usage-role="coordinator"]').text()).toContain("55%")
  expect(body.get('[data-agent-usage-role="executor"]').text()).toContain("70%")
})

test("shows unavailable state when one supported role returns empty quota while the other role displays actual quota", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { wrapper, pinia } = await mountSuperAgent(room({
    coordinator: "codex",
    provider: "agy",
    coordinatorProviders: [{ id: "codex", name: "Codex" }, { id: "agy", name: "Antigravity" }],
    workerProviders: [{ id: "codex", name: "Codex" }, { id: "agy", name: "Antigravity" }],
  }))
  const providers = useProvidersStore(pinia)
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true

  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "agentUsage").mockImplementation(async id => {
    if (id === "codex") return []
    return [{ id: "weekly", label: "Weekly Limit Remaining", remaining: 0.7 }]
  })
  await flushPromises()

  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const menu = body.get("[data-agent-usage-menu]")
  const codexCard = menu.get('[data-agent-usage-role="coordinator"]')
  const agyCard = menu.get('[data-agent-usage-role="executor"]')
  expect(codexCard.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
  expect(codexCard.find("[data-agent-quota-item]").exists()).toBe(false)
  expect(codexCard.text()).not.toContain("0%")
  expect(agyCard.text()).toContain("70%")
})

test("keeps distinct accounts of the same template isolated and ignores active or archived tickets", async () => {
  const { wrapper, pinia } = await mountSuperAgent(room({
    coordinator: "claude-work",
    provider: "claude-personal",
    coordinatorProviders: [
      { id: "claude-work", name: "Claude Work" },
      { id: "claude-personal", name: "Claude Personal" },
    ],
    workerProviders: [
      { id: "claude-work", name: "Claude Work" },
      { id: "claude-personal", name: "Claude Personal" },
      { id: "agy", name: "Antigravity" },
      { id: "omp", name: "Oh My Pi" },
    ],
    tickets: [
      ticket("Migrate auth", { provider: "agy", sessionId: "s-agy" }),
      ticket("Archived work", { provider: "omp", sessionId: "s-omp", archiveState: "archived" }),
    ],
  }))
  const providers = useProvidersStore(pinia)
  providers.providers = [
    { id: "claude-work", name: "Claude Work", template: "claude-code", icon: "claude" },
    { id: "claude-personal", name: "Claude Personal", template: "claude-code", icon: "claude" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
    { id: "omp", name: "Oh My Pi", template: "omp" },
  ]
  providers.ready = providers.loaded = true

  const agents = useAgentSessionsStore(pinia)
  const byProvider: Record<string, AgentQuotaItem[]> = {
    "claude-work": [{ id: "5h", label: "5-hour limit", remaining: 0.8 }],
    "claude-personal": [{ id: "5h", label: "5-hour limit", remaining: 0.25 }],
    agy: [{ id: "weekly", label: "Weekly Limit Remaining", remaining: 0.6 }],
  }
  const usageSpy = vi.spyOn(agents, "agentUsage").mockImplementation(async id => byProvider[id] ?? [])
  await flushPromises()

  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  expect(body.get("[data-agent-usage-summary]").text()).toBe("Claude Work · Claude Personal")

  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()
  expect(usageSpy.mock.calls.map(([id]) => id)).toEqual(["claude-work", "claude-personal"])

  const cards = body.get("[data-agent-usage-menu]").findAll("[data-agent-usage-role]")
  expect(cards.map(card => card.attributes("data-agent-usage-provider"))).toEqual([
    "claude-work",
    "claude-personal",
  ])
  expect(cards[0]!.text()).toContain("Coordinator")
  expect(cards[0]!.text()).toContain("Claude Work")
  expect(cards[0]!.text()).toContain("80%")
  expect(cards[0]!.text()).not.toContain("25%")

  expect(cards[1]!.text()).toContain("Executor")
  expect(cards[1]!.text()).toContain("Claude Personal")
  expect(cards[1]!.text()).toContain("25%")
  expect(cards[1]!.text()).not.toContain("80%")
  expect(body.get("[data-agent-usage-menu]").text()).not.toContain("Antigravity")
})

test("keeps both cards visible with unavailable copy and zero usage queries when neither role supports quota", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { wrapper, pinia } = await mountSuperAgent(room({
    coordinator: "dsh",
    provider: "cursor",
    coordinatorProviders: [{ id: "dsh", name: "DeepSeek Harness" }],
    workerProviders: [{ id: "dsh", name: "DeepSeek Harness" }, { id: "cursor", name: "Cursor" }, { id: "agy", name: "Antigravity" }],
    tickets: [ticket("Background task", { provider: "agy", sessionId: "s-agy" })],
  }))
  const providers = useProvidersStore(pinia)
  providers.providers = [
    { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
    { id: "cursor", name: "Cursor", template: "cursor" },
    { id: "agy", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true
  const agents = useAgentSessionsStore(pinia)
  const usageSpy = vi.spyOn(agents, "agentUsage").mockResolvedValue([])
  await flushPromises()

  await wrapper.get("[data-project-model-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  expect(body.get("[data-agent-usage-summary]").text()).toBe("DeepSeek Harness · Cursor")

  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const cards = body.get("[data-agent-usage-menu]").findAll("[data-agent-usage-role]")
  expect(cards).toHaveLength(2)
  expect(cards[0]!.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
  expect(cards[1]!.get("[data-agent-usage-empty]").text()).toBe("暂无可用额度信息。")
  expect(usageSpy).not.toHaveBeenCalled()
})

test("supports mobile touch bottom sheet dual cards and refreshes after TTL expiry or provider revision change", async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(new Date("2026-11-29T00:00:00Z"))

  const { wrapper, pinia } = await mountSuperAgent(
    room({
      coordinator: "codex",
      provider: "codex",
      coordinatorProviders: [{ id: "codex", name: "Codex" }],
      workerProviders: [{ id: "codex", name: "Codex" }],
    }),
    { ios: true },
  )
  const providers = useProvidersStore(pinia)
  providers.providers = [{ id: "codex", name: "Codex", template: "codex" }]
  providers.revision = "rev-1"
  providers.ready = providers.loaded = true

  let callCount = 0
  vi.spyOn(AgentClient.prototype, "connect").mockResolvedValue(undefined)
  vi.spyOn(AgentClient.prototype, "call").mockImplementation(async method => {
    if (method === "initialize") return {}
    if (method === "_deskfleet/agent/usage") {
      callCount++
      return [{ id: "5h", label: "5h limit", remaining: callCount === 1 ? 0.8 : callCount === 2 ? 0.65 : 0.5 }]
    }
    if (method === "_deskfleet/agent/configuration") {
      return { provider: { id: "codex", name: "Codex" }, models: null, reasoningEfforts: null, modes: null }
    }
    return undefined
  })
  await flushPromises()

  const trigger = wrapper.get("[data-project-model-trigger]")
  const body = new DOMWrapper(document.body)
  await trigger.trigger("click")
  await flushPromises()

  const usageToggle = body.get("[data-agent-view-usage]")
  expect(usageToggle.classes()).toContain("min-h-11")
  expect(usageToggle.attributes("aria-expanded")).toBe("false")
  expect(usageToggle.attributes("aria-controls")).toBeTruthy()
  expect(usageToggle.get("[data-agent-usage-summary]").text()).toBe("Codex · Codex")
  await usageToggle.trigger("click")
  await flushPromises()
  expect(usageToggle.attributes("aria-expanded")).toBe("true")
  const touchMenu = body.get("[data-agent-usage-menu]")
  expect(touchMenu.attributes("id")).toBe(usageToggle.attributes("aria-controls"))
  expect(touchMenu.findAll("[data-agent-usage-role]").map(card => card.attributes("data-agent-usage-role"))).toEqual(["coordinator", "executor"])
  expect(touchMenu.get('[data-agent-usage-role="coordinator"]').text()).toContain("80%")
  expect(touchMenu.get('[data-agent-usage-role="executor"]').text()).toContain("80%")
  expect(callCount).toBe(1)

  // Changing providers.revision invalidates the cache and refreshes both cards from one RPC.
  providers.revision = "rev-2"
  await flushPromises()
  expect(body.get('[data-agent-usage-role="coordinator"]').text()).toContain("65%")
  expect(body.get('[data-agent-usage-role="executor"]').text()).toContain("65%")
  expect(callCount).toBe(2)

  // Closing the sheet and reopening after the 60s cache TTL expires triggers a fresh read.
  await body.get('[aria-label="Close"]').trigger("click")
  await flushPromises()
  vi.advanceTimersByTime(61_000)
  await trigger.trigger("click")
  await flushPromises()
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()
  expect(body.get('[data-agent-usage-role="coordinator"]').text()).toContain("50%")
  expect(body.get('[data-agent-usage-role="executor"]').text()).toContain("50%")
  expect(callCount).toBe(3)
})

test("preserves execution session error alert and reload button when agentUsage fails", async () => {
  const pinia = createPinia()
  piniaInstances.push(pinia)
  const providers = useProvidersStore(pinia)
  providers.providers = [{ id: "codex", name: "Codex", template: "codex" }]
  providers.selectedId = "codex"
  providers.ready = providers.loaded = true

  const agents = useAgentSessionsStore(pinia)
  vi.spyOn(agents, "agentConfiguration").mockResolvedValue({
    provider: { id: "codex", name: "Codex" },
    models: null,
    reasoningEfforts: null,
    modes: null,
  })
  const usageSpy = vi.spyOn(agents, "agentUsage")
    .mockRejectedValueOnce(new Error("Rate limit probe failed"))
    .mockRejectedValueOnce(new Error("Rate limit probe failed"))
    .mockResolvedValueOnce([{ id: "5h", label: "5-hour limit", remaining: 0.9 }])

  const selector = mount(AgentConfigurationSelector, {
    attachTo: document.body,
    props: { workspaceId: "A", providerId: "codex" },
    global: { plugins: [i18n, pinia] },
  })
  wrappers.push(selector)

  await selector.get("[data-agent-configuration-trigger]").trigger("click")
  await flushPromises()
  const body = new DOMWrapper(document.body)
  await body.get("[data-agent-view-usage]").trigger("click")
  await flushPromises()

  const menu = body.get("[data-agent-usage-menu]")
  expect(menu.get('[role="alert"]').text()).toBe("Rate limit probe failed")
  await menu.get("[data-agent-usage-reload]").trigger("click")
  await flushPromises()
  expect(usageSpy).toHaveBeenLastCalledWith("codex", { force: true })
  expect(menu.text()).toContain("90%")
})
