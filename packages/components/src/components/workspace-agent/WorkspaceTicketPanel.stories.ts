import { onMounted, useTemplateRef } from "vue"
import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { FollowUpRunRecord, SuperTicket } from "@deskfleet/protocol/super-agent"
import { i18n } from "../../i18n/index.ts"
import type { ArchivedWorkspaceItem } from "../../services/workspace-archived-items.ts"
import WorkspaceTicketPanel from "./WorkspaceTicketPanel.vue"

const ticket = (over: Partial<SuperTicket> & Pick<SuperTicket, "id" | "title">): SuperTicket => ({
  scope: "",
  summary: "",
  provider: "codex",
  updatedAt: "2026-12-01T09:00:00.000Z",
  ...over,
})

const activeTickets: SuperTicket[] = [
  ticket({
    id: "t-perf",
    title: "Home first-paint budget",
    scope: "Cut render-blocking work on the marketing home route: fonts, hero image, and the usage chart bundle.",
    summary: "Chart bundle is now lazy; measuring the font swap next.",
    status: "working",
    accentSlot: 21,
    sessionId: "sess-perf",
    workerContext: "directory",
    provider: "codex",
  }),
  ticket({
    id: "t-auth",
    title: "Refresh-token race on reload",
    scope: "Concurrent refreshes overwrite each other's token, so a reload sometimes signs the user out.",
    latestAcceptance: "A hard reload during an in-flight refresh keeps the session.",
    status: "attention",
    accentSlot: 3,
    sessionId: "sess-auth",
    workerContext: "directory",
    provider: "claude-code",
  }),
  ticket({
    id: "t-pay",
    title: "Idempotent payment callbacks",
    scope: "Deduplicate repeated gateway callbacks by settlement id.",
    summary: "Queued behind the auth fix.",
    status: "queued",
    accentSlot: 33,
    referenceTicketId: "t-auth",
    provider: "codex",
  }),
  ticket({
    id: "t-infra",
    title: "Nightly build keeps timing out on the ARM runner",
    scope: "The ARM runner exceeds its 60 minute budget roughly one night in three.",
    status: "blocked",
    accentSlot: 45,
    provider: "cursor",
  }),
]

const run = (over: Partial<FollowUpRunRecord> & Pick<FollowUpRunRecord, "id" | "summary">): FollowUpRunRecord => ({
  userId: "u-1",
  workspaceId: "ws-1",
  sourceKind: "schedule",
  sourceId: "sched-nightly",
  runKey: over.id,
  createdAt: "2026-12-01T02:00:00.000Z",
  updatedAt: "2026-12-01T02:14:00.000Z",
  startedAt: "2026-12-01T02:00:00.000Z",
  finishedAt: "2026-12-01T02:14:00.000Z",
  status: "completed",
  delivered: true,
  evidenceAvailability: "available",
  ...over,
})

const linkedRun = run({
  id: "run-perf-1",
  ticketId: "t-perf",
  scheduleId: "sched-nightly",
  scheduleTitle: "Nightly performance budget",
  summary: "LCP improved from 3.4s to 2.1s after the chart bundle was deferred.",
  detail: "Lighthouse median of 5 runs on the home route, throttled to Slow 4G.",
  provider: "codex",
  deliveredMessageId: "m-perf-1",
  sessionId: "sess-run-perf",
})

const standaloneRuns: FollowUpRunRecord[] = [
  run({
    id: "run-dep",
    scheduleId: "sched-deps",
    scheduleTitle: "Dependency audit",
    summary: "Two advisories found; both are dev-only and already patched upstream.",
    provider: "claude-code",
    deliveredMessageId: "m-dep",
    sessionId: "sess-dep",
  }),
  run({
    id: "run-flake",
    sourceKind: "session",
    sourceId: "sess-flake",
    scheduleTitle: "Flaky test sweep",
    status: "attention",
    summary: "The media reconnect suite failed 3 of 20 runs and needs a decision.",
    error: "timeout waiting for PyroWave upgrade",
    provider: "codex",
    evidenceAvailability: "partial",
    deliveredMessageId: "m-flake",
  }),
]

const archivedEntries: ArchivedWorkspaceItem[] = [
  {
    kind: "ticket",
    id: "t-sidebar",
    ticket: ticket({
      id: "t-sidebar",
      title: "Sidebar unread badges",
      scope: "Unread counts drifted after archiving a worker session.",
      summary: "Reconciled against the daemon's authoritative archive states.",
      accentSlot: 18,
      archiveState: "archived",
      archivedAt: "2026-11-30T18:00:00.000Z",
      sessionId: "sess-sidebar",
      workerContext: "directory",
    }),
  },
  {
    kind: "run",
    id: "run-old",
    run: run({
      id: "run-old",
      scheduleTitle: "Nightly performance budget",
      summary: "No regressions.",
      archiveState: "archived",
      startedAt: "2026-11-29T02:00:00.000Z",
      finishedAt: "2026-11-29T02:11:00.000Z",
      provider: "codex",
    }),
  },
]

const PROVIDERS: Record<string, string> = { codex: "Codex", "claude-code": "Claude Code", cursor: "Cursor" }
const evidenceLabels = {
  archived: "superAgent.followUp.evidenceArchived",
  deleted: "superAgent.followUp.evidenceDeleted",
  partial: "superAgent.followUp.evidencePartial",
  restricted: "superAgent.followUp.evidenceRestricted",
} as const

function formatRunTime(iso?: string) {
  return iso ? new Intl.DateTimeFormat(i18n.global.locale.value, {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).format(new Date(iso)) : ""
}

function runActionTitle(run: FollowUpRunRecord) {
  const title = run.scheduleTitle ?? run.sourceId
  const stamp = formatRunTime(run.finishedAt ?? run.startedAt)
  return stamp ? `${title} · ${stamp}` : title
}

const baseArgs = {
  activeTickets,
  archivedEntries,
  activeStandaloneRuns: standaloneRuns,
  runsByTicketId: new Map([["t-perf", [linkedRun]]]),
  busy: false,
  touch: false,
  hasMoreRuns: true,
  runsLoading: false,
  canArchiveTicket: () => true,
  canArchiveRun: () => true,
  canLocateTicket: () => true,
  canLocateRun: (r: FollowUpRunRecord) => !!r.deliveredMessageId,
  ticketSessionTo: (t: SuperTicket) => t.sessionId ? { name: "session", params: { sessionId: t.sessionId } } : undefined,
  referenceTitleFor: (t: SuperTicket) => t.referenceTicketId === "t-auth" ? "Refresh-token race on reload" : undefined,
  progressText: (summary: string) => summary,
  providerName: (id: string) => PROVIDERS[id] ?? id,
  runStatusLabel: (status?: FollowUpRunRecord["status"]) =>
    status ? i18n.global.t(`superAgent.followUp.runStatus.${status}`) : "",
  formatRunTime,
  evidenceLabelFor: (r: FollowUpRunRecord) =>
    r.evidenceAvailability === "available" ? undefined : i18n.global.t(evidenceLabels[r.evidenceAvailability]),
  runSourceLabel: (r: FollowUpRunRecord) =>
    i18n.global.t(r.sourceKind === "schedule" ? "superAgent.followUp.fromSchedule" : "superAgent.followUp.fromSession", { title: r.scheduleTitle ?? r.sourceId }),
  runLocateLabel: (r: FollowUpRunRecord, linked: boolean) =>
    i18n.global.t("superAgent.followUp.locateRunMessage", { name: linked ? r.scheduleTitle ?? r.sourceId : runActionTitle(r) }),
  runArchiveLabel: (r: FollowUpRunRecord, archive: boolean) =>
    `${i18n.global.t(archive ? "superAgent.followUp.archiveRun" : "superAgent.followUp.restoreRun")} · ${runActionTitle(r)}`,
  sessionRoute: (sessionId: string) => ({ name: "session", params: { sessionId } }),
  scheduleRoute: (scheduleId: string) => ({ name: "schedules", params: { scheduleId } }),
}

const meta = {
  title: "Domain/Workspace Agent/WorkspaceTicketPanel",
  component: WorkspaceTicketPanel,
  tags: ["autodocs"],
  args: baseArgs,
  render: args => ({
    components: { WorkspaceTicketPanel },
    setup: () => ({ args }),
    // The popover host is 24rem wide; the story mirrors it so density reads true.
    template: `
      <div class="ui-menu w-96 max-w-full bg-ui-surface p-3">
        <WorkspaceTicketPanel v-bind="args" />
      </div>
    `,
  }),
} satisfies Meta<typeof WorkspaceTicketPanel>

export default meta
type Story = StoryObj<typeof meta>

/** The default board: four parallel tickets, one with a linked run, plus standalone runs. */
export const WorkBoard: Story = {}

/** One ticket pinned with focus, which filters the transcript behind the panel. */
export const Focused: Story = { args: { focusedTicketId: "t-auth" } }

/** Nothing dispatched yet beyond background runs. */
export const RunsOnly: Story = {
  args: { activeTickets: [], archivedEntries: [], runsByTicketId: new Map(), hasMoreRuns: false },
}

/** A follow-up listing error surfaces inline without hiding the board. */
export const WithError: Story = { args: { error: "Could not reach the machine to list run records." } }

/** Docked-rail width, where the panel is taller and narrower than the popover. */
export const RailWidth: Story = {
  render: args => ({
    components: { WorkspaceTicketPanel },
    setup: () => ({ args }),
    template: `
      <div class="h-[720px] w-72 overflow-y-auto border-l border-ui-border bg-ui-canvas p-3">
        <WorkspaceTicketPanel v-bind="args" />
      </div>
    `,
  }),
}

/** Every disclosure opened, to review the dense body copy the board normally folds away. */
export const Expanded: Story = {
  render: args => ({
    components: { WorkspaceTicketPanel },
    setup() {
      const panel = useTemplateRef<HTMLElement>("panel")
      onMounted(() => {
        for (const el of panel.value?.querySelectorAll("details") ?? []) el.open = true
      })
      return { args, panel }
    },
    template: `
      <div ref="panel" class="ui-menu w-96 max-w-full bg-ui-surface p-3">
        <WorkspaceTicketPanel v-bind="args" />
      </div>
    `,
  }),
}
