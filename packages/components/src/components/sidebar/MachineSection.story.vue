<script setup lang="ts">
import type { GithubPullRequest } from "@deskfleet/client/central"
import { useEventBus } from "@vueuse/core"
import { defineComponent, h, onScopeDispose, type PropType } from "vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { githubSettingsChanged } from "../../services/github-settings-events.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import type { MachineSummary } from "../../stores/fleet-types.ts"
import { useMachineBatteriesStore } from "../../stores/machine-batteries.ts"
import { usePullRequestsStore } from "../../stores/pull-requests.ts"
import MachineSection from "./MachineSection.vue"

const sampleMachine: MachineSummary = {
  id: "machine-1",
  name: "MacBook Pro (Studio)",
  local: true,
  online: true,
  desktop: true,
  terminals: [
    { id: "term-1", title: "zsh — deskfleet", cwd: "/workspace/deskfleet" },
  ],
  sessions: [
    {
      id: "sess-direct-1",
      title: "Quick shell script audit",
      provider: "Claude Code",
      providerIcon: "claude",
      providerTemplate: "claude-code",
      archiveState: "active",
    },
  ],
  workspaces: [
    {
      id: "ws-1",
      name: "deskfleet-monorepo",
      directories: [{ path: "/workspace/deskfleet" }],
      terminals: [
        { id: "term-1", title: "zsh — deskfleet", cwd: "/workspace/deskfleet" },
      ],
      sessions: [
        {
          id: "sess-1",
          title: "Add Story for UI components",
          provider: "Claude Code",
          providerIcon: "claude",
          providerTemplate: "claude-code",
          archiveState: "active",
        },
        {
          id: "sess-3",
          title: "Optimize terminal scrollback buffer",
          provider: "Codex",
          providerIcon: "openai",
          providerTemplate: "codex",
          archiveState: "active",
        },
      ],
    },
    {
      id: "ws-2",
      name: "cloud-control-plane",
      directories: [{ path: "/workspace/cloud-api" }],
      terminals: [],
      sessions: [],
    },
  ],
}

const unreadMachine: MachineSummary = {
  ...sampleMachine,
  sessions: sampleMachine.sessions.map(session => ({ ...session, lastCompletedSeq: "12" })),
  workspaces: sampleMachine.workspaces.map(workspace => ({
    ...workspace,
    sessions: workspace.sessions.map((session, index) => ({ ...session, lastCompletedSeq: "12", lastReadSeq: index === 0 ? "8" : "12" })),
  })),
}

const offlineMachine: MachineSummary = {
  ...sampleMachine,
  id: "machine-3",
  name: "Windows GPU Workstation",
  local: false,
  online: false,
  lastSeen: "2026-10-28T09:15:00Z",
}

const emptyMachine: MachineSummary = {
  id: "machine-2",
  name: "Linux Build Server",
  local: false,
  online: true,
  desktop: false,
  terminals: [],
  sessions: [],
  workspaces: [],
}

const pullRequests: GithubPullRequest[] = [
  { number: 128, title: "Add GitHub pull request status", url: "https://github.com/deskfleet/app/pull/128", state: "open" },
  { number: 127, title: "Explore faster workspace startup", url: "https://github.com/deskfleet/app/pull/127", state: "draft" },
  { number: 126, title: "Connect GitHub App settings", url: "https://github.com/deskfleet/app/pull/126", state: "merged" },
  { number: 125, title: "Replace legacy session navigation", url: "https://github.com/deskfleet/app/pull/125", state: "closed" },
]

const pullRequestMachine: MachineSummary = {
  ...sampleMachine,
  sessions: [],
  terminals: [],
  workspaces: [{
    ...sampleMachine.workspaces[0]!,
    terminals: [],
    sessions: pullRequests.map((pr, index) => ({
      id: `pr-${pr.state}`,
      title: pr.title,
      provider: "Codex",
      providerIcon: "openai",
      providerTemplate: "codex",
      archiveState: "active",
      lastCompletedSeq: "10",
      lastReadSeq: index === 0 ? "9" : "10",
    })),
  }],
}

const PullRequestStatusHarness = defineComponent({
  name: "PullRequestStatusHarness",
  setup() {
    const account = useAccountSession()!
    const central = account.central
    const originalSettings = central.githubSettings
    const originalPullRequest = central.githubPullRequest
    const originalCatalog = central.catalog
    const fleet = useFleetStore()
    const originalSnapshot = fleet.catalog
    const githubBranches = pullRequests.map(pr => ({
      sessionId: `pr-${pr.state}`,
      repositories: [{ repository: "deskfleet/app", headRepository: "deskfleet/app", branch: pr.state }],
    }))
    if (fleet.catalog) fleet.catalog = { ...fleet.catalog, githubBranches }
    const bus = useEventBus(githubSettingsChanged)
    central.githubSettings = async () => ({ configured: true, authorized: true, actAsYou: true, login: "octocat", manageUrl: null })
    central.githubPullRequest = async query => ({ pullRequest: pullRequests.find(pr => pr.state === query.branch) ?? null })
    central.catalog = async (teamId, machineId) => {
      const result = await originalCatalog(teamId, machineId)
      return { ...result, snapshot: { ...result.snapshot, githubBranches } }
    }
    const store = usePullRequestsStore()
    void central.githubSettings().then(settings => bus.emit({ central, settings }))
    void store.refresh()
    onScopeDispose(() => {
      central.githubSettings = originalSettings
      central.githubPullRequest = originalPullRequest
      central.catalog = originalCatalog
      fleet.catalog = originalSnapshot
      bus.emit({ central, settings: { configured: false, authorized: false, actAsYou: false, login: null, manageUrl: null } })
    })
    return () => h(
      "div",
      { class: "w-80 p-2 bg-ui-sidebar border border-ui-border rounded-lg" },
      [h(MachineSection, { machine: pullRequestMachine })],
    )
  },
})

const BatteryStatusHarness = defineComponent({
  name: "BatteryStatusHarness",
  props: {
    percent: {
      type: Number,
      required: true,
    },
    state: {
      type: String as PropType<"charging" | "discharging">,
      required: true,
    },
  },
  setup(props) {
    const account = useAccountSession()!
    const store = useMachineBatteriesStore()
    const original = account.central.rpc
    const battery = { percent: props.percent, state: props.state }
    account.central.rpc = ((teamId, machineId, method, params) => method === "systemStatus"
      ? Promise.resolve({ battery })
      : original(teamId, machineId, method, params)) as typeof account.central.rpc
    void Promise.resolve().then(() => store.refresh(true))
    onScopeDispose(() => {
      account.central.rpc = original
    })
    return () => h(
      "div",
      { class: "w-72 p-2 bg-ui-sidebar border border-ui-border rounded-lg" },
      [h(MachineSection, { machine: sampleMachine })],
    )
  },
})
</script>

<template>
  <Story title="Interactive & Collapsible/Collapsible Panels/MachineSection" auto-props-disabled>
    <Variant title="Local Online Machine">
      <div class="w-64 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
        <MachineSection :machine="sampleMachine" />
      </div>
    </Variant>

    <Variant title="Unread Results">
      <div class="w-64 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
        <MachineSection :machine="unreadMachine" />
      </div>
    </Variant>

    <Variant title="Remote Offline Machine">
      <div class="w-64 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
        <MachineSection :machine="offlineMachine" />
      </div>
    </Variant>

    <Variant title="Empty Machine">
      <div class="w-64 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
        <MachineSection :machine="emptyMachine" />
      </div>
    </Variant>

    <Variant title="Pull Request Statuses">
      <PullRequestStatusHarness />
    </Variant>

    <Variant title="Battery Status">
      <BatteryStatusHarness :percent="68.4" state="charging" />
    </Variant>

    <Variant title="Battery Low">
      <BatteryStatusHarness :percent="12" state="discharging" />
    </Variant>
  </Story>
</template>
