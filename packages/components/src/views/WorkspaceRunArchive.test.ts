import type { SuperAgentApi } from "@deskfleet/client/desktop-api"
import { mockSuperAgentApi } from "../test/super-agent.ts"
import { getClient } from "@deskfleet/client/platform"
import type { FollowUpRunRecord, SuperMessage, SuperSnapshot, SuperTicket } from "@deskfleet/protocol/super-agent"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { ref } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { accountSessionKey } from "../composables/useAccountSession.ts"
import { platformClientKey } from "../composables/usePlatformClient.ts"
import { i18n } from "../i18n/index.ts"
import { sortArchivedWorkspaceItems } from "../services/workspace-archived-items.ts"
import WorkspaceAgentView from "./WorkspaceAgentView.vue"

const makeTicket = (id: string, title: string, extra: Partial<SuperTicket> = {}): SuperTicket => ({
  id,
  title,
  scope: title,
  summary: "",
  provider: "codex",
  updatedAt: "2026-11-25T06:00:00.000Z",
  ...extra,
})

const makeRun = (id: string, extra: Partial<FollowUpRunRecord> = {}): FollowUpRunRecord => ({
  id,
  userId: "user-1",
  workspaceId: "ws-run-archive",
  sourceKind: "schedule",
  sourceId: "sched-update",
  runKey: `run:${id}`,
  scheduleId: "sched-update",
  scheduleTitle: "检查 deskfleet 更新",
  runId: id,
  sessionId: `sess-${id}`,
  provider: "codex",
  startedAt: "2026-11-28T00:09:00.000Z",
  finishedAt: "2026-11-28T00:09:30.000Z",
  status: "completed",
  delivered: true,
  deliveredMessageId: `msg-${id}`,
  summary: `摘要 ${id}`,
  detail: `详情 ${id}`,
  evidenceAvailability: "available",
  createdAt: "2026-11-28T00:09:00.000Z",
  updatedAt: "2026-11-28T00:09:30.000Z",
  ...extra,
})

const makeMessage = (id: string, extra: Partial<SuperMessage> = {}): SuperMessage => ({
  id,
  role: "assistant",
  text: id,
  createdAt: "2026-11-28T00:09:30.000Z",
  ...extra,
})

const cleanup: (() => void)[] = []
const originalLocale = i18n.global.locale.value

afterEach(() => {
  while (cleanup.length) cleanup.pop()?.()
  document.body.innerHTML = ""
  i18n.global.locale.value = originalLocale
  vi.restoreAllMocks()
})

test("sortArchivedWorkspaceItems orders archived tickets and runs by archivedAt descending with legacy fallbacks", () => {
  const legacyNoTimestamp = makeTicket("t-legacy-empty", "无时间旧归档", {
    archiveState: "archived",
    updatedAt: "",
  })
  const legacyWithUpdated = makeTicket("t-legacy-updated", "缺少 archivedAt 的旧事项", {
    archiveState: "archived",
    updatedAt: "2026-11-26T12:00:00.000Z",
  })
  const ticketArchivedFirst = makeTicket("t-archived-1", "较早归档事项", {
    archiveState: "archived",
    updatedAt: "2026-11-27T08:00:00.000Z",
    archivedAt: "2026-11-27T08:00:00.000Z",
  })
  const runArchivedSecond = makeRun("run-newer-exec-archived-earlier", {
    archiveState: "archived",
    createdAt: "2026-11-28T00:09:00.000Z",
    finishedAt: "2026-11-28T00:09:30.000Z",
    updatedAt: "2026-11-28T10:00:00.000Z",
    archivedAt: "2026-11-28T10:00:00.000Z",
  })
  const runArchivedLatest = makeRun("run-older-exec-archived-latest", {
    archiveState: "archived",
    createdAt: "2026-11-26T00:08:00.000Z",
    finishedAt: "2026-11-26T00:08:30.000Z",
    updatedAt: "2026-11-28T10:05:00.000Z",
    archivedAt: "2026-11-28T19:05:00+09:00", // Same as 2026-11-28T10:05:00Z, different offset format
  })
  const legacyRun = makeRun("run-legacy-no-archived-at", {
    archiveState: "archived",
    createdAt: "2026-11-25T00:08:00.000Z",
    finishedAt: "2026-11-25T00:08:30.000Z",
    updatedAt: "2026-11-25T00:08:30.000Z",
  })

  const sorted = sortArchivedWorkspaceItems(
    [legacyNoTimestamp, legacyWithUpdated, ticketArchivedFirst],
    [runArchivedSecond, legacyRun, runArchivedLatest],
  )

  expect(sorted.map(item => `${item.kind}:${item.id}`)).toEqual([
    "run:run-older-exec-archived-latest",
    "run:run-newer-exec-archived-earlier",
    "ticket:t-archived-1",
    "ticket:t-legacy-updated",
    "run:run-legacy-no-archived-at",
    "ticket:t-legacy-empty",
  ])
})

test("archives individual follow-up runs from the same schedule, puts newly archived runs on top of the archived list, and preserves state and order after reload", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"

  const legacyArchivedTicket = makeTicket("t-legacy-arch", "存量旧归档事项", {
    archiveState: "archived",
    scope: "没有 archivedAt 字段的存量事项",
    updatedAt: "2026-11-25T10:00:00.000Z",
  })
  const recentArchivedTicket = makeTicket("t-recent-arch", "先前归档事项", {
    archiveState: "archived",
    accentSlot: 9,
    scope: "带有 archivedAt 的既有归档事项",
    updatedAt: "2026-11-27T18:00:00.000Z",
    archivedAt: "2026-11-27T18:00:00.000Z",
  })
  const runNov28 = makeRun("run-nov-28", {
    startedAt: "2026-11-28T00:09:00.000Z",
    finishedAt: "2026-11-28T00:09:10.000Z",
    createdAt: "2026-11-28T00:09:00.000Z",
    updatedAt: "2026-11-28T00:09:10.000Z",
    deliveredMessageId: "msg-run-nov-28",
    summary: "11月28日检查结论",
  })
  const runNov27 = makeRun("run-nov-27", {
    startedAt: "2026-11-27T00:08:00.000Z",
    finishedAt: "2026-11-27T00:08:10.000Z",
    createdAt: "2026-11-27T00:08:00.000Z",
    updatedAt: "2026-11-27T00:08:10.000Z",
    deliveredMessageId: "msg-run-nov-27",
    summary: "11月27日检查结论",
  })
  const runNov26 = makeRun("run-nov-26", {
    startedAt: "2026-11-26T00:08:00.000Z",
    finishedAt: "2026-11-26T00:08:10.000Z",
    createdAt: "2026-11-26T00:08:00.000Z",
    updatedAt: "2026-11-26T00:08:10.000Z",
    deliveredMessageId: "msg-run-nov-26",
    summary: "11月26日检查结论",
  })

  let state: SuperSnapshot = {
    workspaceId: "ws-run-archive",
    provider: "codex",
    supportsProactiveFollowUp: true,
    tickets: [legacyArchivedTicket, recentArchivedTicket],
    messages: [
      makeMessage("msg-run-nov-26", { text: "11月26日检查结论", provenance: { origin: "sa_follow_up", sourceKind: "schedule", sourceId: "sched-update", scheduleId: "sched-update", scheduleTitle: "检查 deskfleet 更新", runId: "run-nov-26" } }),
      makeMessage("msg-run-nov-27", { text: "11月27日检查结论", provenance: { origin: "sa_follow_up", sourceKind: "schedule", sourceId: "sched-update", scheduleId: "sched-update", scheduleTitle: "检查 deskfleet 更新", runId: "run-nov-27" } }),
      makeMessage("msg-run-nov-28", { text: "11月28日检查结论", provenance: { origin: "sa_follow_up", sourceKind: "schedule", sourceId: "sched-update", scheduleId: "sched-update", scheduleTitle: "检查 deskfleet 更新", runId: "run-nov-28" } }),
    ],
    followUpRuns: [runNov28, runNov27, runNov26],
  }

  const archiveTimestamps = [
    "2026-11-28T10:00:00.000Z",
    "2026-11-28T10:05:00.000Z",
  ]
  let archiveStep = 0

  const api: SuperAgentApi = mockSuperAgentApi({
    snapshot: vi.fn<SuperAgentApi["snapshot"]>(async () => structuredClone(state)),
    send: vi.fn<SuperAgentApi["send"]>(async () => structuredClone(state)),
    correct: vi.fn<SuperAgentApi["correct"]>(async () => structuredClone(state)),
    settings: vi.fn<SuperAgentApi["settings"]>(async () => structuredClone(state)),
    archiveTicket: vi.fn<NonNullable<SuperAgentApi["archiveTicket"]>>(async ({ ticketId, archived }) => {
      const ts = archiveTimestamps[archiveStep++] ?? "2026-11-28T10:10:00.000Z"
      state = {
        ...state,
        tickets: state.tickets.map(ticket => {
          if (ticket.id !== ticketId) return ticket
          if (archived) return { ...ticket, archiveState: "archived", archivedAt: ts, updatedAt: ts }
          const { archiveState: _s, archivedAt: _a, ...rest } = ticket
          return { ...rest, updatedAt: ts }
        }),
      }
      return structuredClone(state)
    }),
    archiveFollowUpRun: vi.fn<NonNullable<SuperAgentApi["archiveFollowUpRun"]>>(async ({ runRecordId, archived }) => {
      const ts = archiveTimestamps[archiveStep++] ?? "2026-11-28T10:10:00.000Z"
      state = {
        ...state,
        followUpRuns: (state.followUpRuns ?? []).map(run => {
          if (run.id !== runRecordId) return run
          if (archived) return { ...run, archiveState: "archived", archivedAt: ts, updatedAt: ts }
          const { archiveState: _s, archivedAt: _a, ...rest } = run
          return { ...rest, updatedAt: ts }
        }),
      }
      return structuredClone(state)
    }),
  })

  const mountPage = async (): Promise<VueWrapper> => {
    const pinia = createPinia()
    const machines = ref([{ id: "local-daemon", teamId: "team-1", name: "Studio Mac", online: true }])
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/", name: "new-session", component: { template: "<div />" } },
        { path: "/workspaces/:workspaceId/agent", name: "workspace-agent", component: { template: "<div />" } },
        { path: "/sessions/:sessionId", name: "session", component: { template: "<div />" } },
        { path: "/schedules/:scheduleId", name: "schedules", component: { template: "<div />" } },
      ],
    })
    await router.push("/workspaces/ws-run-archive/agent")
    await router.isReady()
    const wrapper = mount(WorkspaceAgentView, {
      props: { api, workspaceId: "ws-run-archive" },
      attachTo: document.body,
      global: {
        plugins: [pinia, router, i18n],
        provide: {
          [platformClientKey as symbol]: { ...getClient(), superAgent: api },
          [accountSessionKey as symbol]: {
            account: ref({ serverUrl: "https://deskfleet.test", user: { id: "user-1" } }),
            teamId: ref("team-1"),
            machineId: ref("local-daemon"),
            localMachineId: ref("local-daemon"),
            machine: ref(machines.value[0]),
            machines,
            connected: ref(true),
          },
        },
        stubs: {
          PaneHeader: { template: "<header><slot /><slot name='actions' /></header>" },
          AgentMarkdown: { props: ["text"], template: "<span>{{ text }}</span>" },
          SessionComposer: { template: "<div />" },
          ProjectModelMenu: { template: "<div />" },
        },
      },
    })
    cleanup.push(() => { wrapper.unmount(); disposePinia(pinia) })
    await flushPromises()
    return wrapper
  }

  const openPanel = async (wrapper: VueWrapper) => {
    const trigger = wrapper.get("[data-tickets-menu]")
    if (trigger.attributes("aria-expanded") !== "true") {
      await trigger.trigger("click")
      await flushPromises()
    }
    return new DOMWrapper(document.getElementById(trigger.attributes("aria-controls")!)!)
  }

  const archivedOrderIds = (panel: DOMWrapper<HTMLElement>) => {
    const list = panel.get("[data-archived-list]")
    return list.findAll("[data-archived-item]").map(el =>
      el.attributes("data-archived-item") === "ticket"
        ? `ticket:${el.attributes("data-archived-ticket")}`
        : `run:${el.attributes("data-ticket-run")}`,
    )
  }

  const scrollSpy = vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {})
  const wrapper1 = await mountPage()
  expect(wrapper1.get("[data-tickets-menu]").text()).toBe("事项（3）")

  // 1. Inspect initial 「运行记录（3）」: each row preserves expand, locate, and adds a disambiguated archive button.
  let panel = await openPanel(wrapper1)
  const runsSection = panel.get("[data-ticket-runs-section]")
  expect(runsSection.text()).toContain("运行记录（3）")
  const runRows = runsSection.findAll("[data-ticket-run]")
  expect(runRows.map(row => row.attributes("data-ticket-run"))).toEqual(["run-nov-28", "run-nov-27", "run-nov-26"])

  const archiveLabels = runRows.map(row => row.get("[data-ticket-run-archive]").attributes("aria-label")!)
  expect(new Set(archiveLabels).size).toBe(3)
  expect(archiveLabels.every(label => label.startsWith("归档运行记录 · 检查 deskfleet 更新"))).toBe(true)
  expect(runsSection.element.querySelectorAll(".sa-ticket-accent, [data-sa-accent-slot]")).toHaveLength(0)

  // Expanding a run row still works independently and does not trigger archive.
  const nov28Details = runRows[0]!.get("details").element as HTMLDetailsElement
  expect(nov28Details.open).toBe(false)
  expect(runRows[0]!.get("[data-ticket-run-archive]").element.closest("details")).toBeNull()
  await runRows[0]!.get("summary").trigger("click")
  expect(api.archiveFollowUpRun).not.toHaveBeenCalled()

  // Right-side locate button still locates the selected run's delivered message.
  await runRows[1]!.get("[data-ticket-run-locate]").trigger("click")
  await flushPromises()
  expect(scrollSpy.mock.contexts).toContain(wrapper1.get('[data-super-message="msg-run-nov-27"]').element)

  // Initial archived list has both existing archived tickets sorted newest-first (timestamped above legacy).
  panel = await openPanel(wrapper1)
  expect(panel.get("[data-archived-list] > summary").text()).toBe("已归档（2）")
  expect(archivedOrderIds(panel)).toEqual(["ticket:t-recent-arch", "ticket:t-legacy-arch"])

  // 2. Archive ONLY run-nov-28 (first archived at T1 = 10:00).
  await panel.get('[data-ticket-runs-section] [data-ticket-run="run-nov-28"] [data-ticket-run-archive]').trigger("click")
  await flushPromises()
  let dialog = new DOMWrapper(document.body).get('[role="dialog"]')
  expect(dialog.text()).toContain("归档运行记录")
  expect(dialog.text()).toContain("原定时任务设置")
  // Cancel keeps state unchanged.
  await dialog.get("[data-confirm-cancel]").trigger("click")
  await flushPromises()
  expect(api.archiveFollowUpRun).not.toHaveBeenCalled()

  panel = await openPanel(wrapper1)
  await panel.get('[data-ticket-runs-section] [data-ticket-run="run-nov-28"] [data-ticket-run-archive]').trigger("click")
  await flushPromises()
  dialog = new DOMWrapper(document.body).get('[role="dialog"]')
  await dialog.findAll("button").at(-1)!.trigger("click")
  await flushPromises()

  expect(api.archiveFollowUpRun).toHaveBeenCalledExactlyOnceWith({
    workspaceId: "ws-run-archive",
    runRecordId: "run-nov-28",
    archived: true,
  })
  expect(wrapper1.get("[data-tickets-menu]").text()).toBe("事项（2）")

  panel = await openPanel(wrapper1)
  expect(panel.get("[data-ticket-runs-section]").text()).toContain("运行记录（2）")
  expect(panel.get("[data-ticket-runs-section]").findAll("[data-ticket-run]").map(r => r.attributes("data-ticket-run"))).toEqual(["run-nov-27", "run-nov-26"])
  expect(panel.get("[data-archived-list] > summary").text()).toBe("已归档（3）")
  expect(archivedOrderIds(panel)).toEqual(["run:run-nov-28", "ticket:t-recent-arch", "ticket:t-legacy-arch"])

  // 3. Archive run-nov-26 (OLDER execution date, archived LATER at T2 = 10:05) -> MUST rank #1 at top!
  await panel.get('[data-ticket-runs-section] [data-ticket-run="run-nov-26"] [data-ticket-run-archive]').trigger("click")
  await flushPromises()
  dialog = new DOMWrapper(document.body).get('[role="dialog"]')
  await dialog.findAll("button").at(-1)!.trigger("click")
  await flushPromises()

  expect(api.archiveFollowUpRun).toHaveBeenCalledTimes(2)
  expect(api.archiveFollowUpRun).toHaveBeenLastCalledWith({
    workspaceId: "ws-run-archive",
    runRecordId: "run-nov-26",
    archived: true,
  })
  expect(wrapper1.get("[data-tickets-menu]").text()).toBe("事项（1）")

  panel = await openPanel(wrapper1)
  expect(panel.get("[data-ticket-runs-section]").findAll("[data-ticket-run]").map(r => r.attributes("data-ticket-run"))).toEqual(["run-nov-27"])
  expect(panel.get("[data-archived-list] > summary").text()).toBe("已归档（4）")
  expect(archivedOrderIds(panel)).toEqual([
    "run:run-nov-26",
    "run:run-nov-28",
    "ticket:t-recent-arch",
    "ticket:t-legacy-arch",
  ])

  // 4. Simulate full reload (unmount & remount against persisted backend state): order and state stay intact!
  wrapper1.unmount()
  document.body.innerHTML = ""
  const wrapper2 = await mountPage()
  expect(wrapper2.get("[data-tickets-menu]").text()).toBe("事项（1）")

  const reloadedPanel = await openPanel(wrapper2)
  expect(reloadedPanel.get("[data-ticket-runs-section]").text()).toContain("运行记录（1）")
  expect(reloadedPanel.get("[data-ticket-runs-section]").findAll("[data-ticket-run]").map(r => r.attributes("data-ticket-run"))).toEqual(["run-nov-27"])
  expect(reloadedPanel.get("[data-archived-list] > summary").text()).toBe("已归档（4）")
  expect(archivedOrderIds(reloadedPanel)).toEqual([
    "run:run-nov-26",
    "run:run-nov-28",
    "ticket:t-recent-arch",
    "ticket:t-legacy-arch",
  ])

  // Existing legacy archived ticket remains expandable and readable; archived run can also be expanded and restored.
  const archivedDetails = reloadedPanel.get("[data-archived-list]").element as HTMLDetailsElement
  archivedDetails.open = true
  await flushPromises()
  expect(reloadedPanel.get('[data-archived-ticket="t-legacy-arch"]').text()).toContain("没有 archivedAt 字段的存量事项")

  const archivedNov26 = reloadedPanel.get('[data-archived-list] [data-ticket-run="run-nov-26"]')
  expect(archivedNov26.text()).toContain("11月26日检查结论")
  await archivedNov26.get("[data-ticket-run-restore]").trigger("click")
  await flushPromises()
  dialog = new DOMWrapper(document.body).get('[role="dialog"]')
  await dialog.findAll("button").at(-1)!.trigger("click")
  await flushPromises()

  expect(api.archiveFollowUpRun).toHaveBeenLastCalledWith({
    workspaceId: "ws-run-archive",
    runRecordId: "run-nov-26",
    archived: false,
  })
  expect(wrapper2.get("[data-tickets-menu]").text()).toBe("事项（2）")
  const afterRestorePanel = await openPanel(wrapper2)
  expect(archivedOrderIds(afterRestorePanel)).toEqual([
    "run:run-nov-28",
    "ticket:t-recent-arch",
    "ticket:t-legacy-arch",
  ])
})
