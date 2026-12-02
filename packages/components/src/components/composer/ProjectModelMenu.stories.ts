import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { ref } from "vue"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useProvidersStore } from "../../stores/providers.ts"
import AgentConfigurationSelector from "./AgentConfigurationSelector.vue"
import ProjectModelMenu from "./ProjectModelMenu.vue"

const baseSnapshot: SuperSnapshot = {
  workspaceId: "ws-1",
  coordinator: "codex",
  provider: "claude-code",
  coordinatorProviders: [
    { id: "codex", name: "Codex" },
    { id: "claude-code", name: "Claude Code" },
    { id: "dsh", name: "DeepSeek Harness" },
    { id: "antigravity", name: "Antigravity" },
  ],
  workerProviders: [
    { id: "codex", name: "Codex" },
    { id: "claude-code", name: "Claude Code" },
    { id: "dsh", name: "DeepSeek Harness" },
    { id: "antigravity", name: "Antigravity" },
  ],
  coordinatorOverrides: {},
  coordinatorOptions: {
    defaultModel: "gpt-5.4",
    defaultReasoningEfforts: ["medium", "high"],
    models: [{ id: "gpt-5.4", name: "GPT-5.4", reasoningEfforts: ["medium", "high"] }],
  },
  coordinatorSelection: { model: "gpt-5.4", reasoningEffort: "medium" },
  workerSelection: { model: "claude-sonnet-4-5", reasoningEffort: "medium" },
  workerAutoApprove: false,
  tickets: [
    {
      id: "ticket-1",
      title: "Migrate auth flow",
      scope: "Update token refresh",
      summary: "",
      provider: "antigravity",
      status: "working",
      updatedAt: "2026-11-29T00:00:00Z",
    },
  ],
  messages: [],
}

const meta = {
  title: "Interactive & Collapsible/Pickers & Menus/ProjectModelMenu",
  component: ProjectModelMenu,
  tags: ["autodocs"],
  args: {
    snapshot: baseSnapshot,
    workers: baseSnapshot.workerProviders!,
    save: async () => true,
  },
} satisfies Meta<typeof ProjectModelMenu>

export default meta
type Story = StoryObj<typeof meta>

function seedStoryProviders(quotaByProvider: Record<string, AgentQuotaItem[]>) {
  const providers = useProvidersStore()
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex", icon: "openai" },
    { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude" },
    { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
    { id: "antigravity", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true
  const agents = useAgentSessionsStore()
  agents.cachedAgentUsage = () => null
  agents.agentUsage = async id => quotaByProvider[id] ?? []
}

export const TwoRoleCards: Story = {
  render: args => ({
    components: { ProjectModelMenu },
    setup() {
      const open = ref(false)
      seedStoryProviders({
        codex: [
          { id: "5h", label: "5h limit", remaining: 0.82, resetsAt: "2026-11-29T08:00:00Z" },
          { id: "weekly", label: "Weekly limit", remaining: 0.64, resetsAt: "2026-12-04T00:00:00Z" },
        ],
        "claude-code": [
          { id: "five_hour", label: "5-hour limit", remaining: 0.78, resetsAt: "2026-11-29T06:30:00Z" },
          { id: "seven_day", label: "Weekly · all models", remaining: 0.18, resetsAt: "2026-12-02T00:00:00Z" },
        ],
      })
      return { args, open }
    },
    template: '<div class="flex min-h-96 items-end p-6"><ProjectModelMenu v-bind="args" v-model:open="open" /></div>',
  }),
}

export const SameProviderTwoCardsAndExecutionParity: Story = {
  render: () => ({
    components: { ProjectModelMenu, AgentConfigurationSelector },
    setup() {
      const open = ref(false)
      seedStoryProviders({
        "claude-code": [
          { id: "five_hour", label: "5-hour limit", remaining: 0.78, resetsAt: "2026-11-29T06:30:00Z" },
          { id: "seven_day", label: "Weekly · all models", remaining: 0.54, resetsAt: "2026-12-02T00:00:00Z" },
        ],
      })
      const snapshot: SuperSnapshot = {
        ...baseSnapshot,
        coordinator: "claude-code",
        provider: "claude-code",
        tickets: [],
      }
      return { snapshot, workers: snapshot.workerProviders ?? [], open, save: async () => true }
    },
    template: `
      <div class="flex min-h-96 items-end gap-8 p-6">
        <div class="flex flex-col gap-2">
          <span class="text-xs text-ui-text-muted">SA Session</span>
          <ProjectModelMenu :snapshot="snapshot" :workers="workers" :save="save" v-model:open="open" />
        </div>
        <div class="flex flex-col gap-2">
          <span class="text-xs text-ui-text-muted">Execution Session</span>
          <AgentConfigurationSelector workspace-id="ws-1" provider-id="claude-code" />
        </div>
      </div>
    `,
  }),
}

export const UnsupportedCoordinatorAndEmptyExecutor: Story = {
  render: () => ({
    components: { ProjectModelMenu },
    setup() {
      const open = ref(false)
      seedStoryProviders({
        "claude-code": [],
        antigravity: [
          { id: "gemini-weekly", label: "Weekly Limit Remaining", group: "Gemini Models", remaining: 0.32 },
        ],
      })
      const snapshot: SuperSnapshot = {
        ...baseSnapshot,
        coordinator: "dsh",
        provider: "claude-code",
      }
      return { snapshot, workers: snapshot.workerProviders ?? [], open, save: async () => true }
    },
    template: '<div class="flex min-h-96 items-end p-6"><ProjectModelMenu :snapshot="snapshot" :workers="workers" :save="save" v-model:open="open" /></div>',
  }),
}

export const TouchBottomSheet: Story = {
  args: {
    touch: true,
  },
  render: args => ({
    components: { ProjectModelMenu },
    setup() {
      const open = ref(false)
      seedStoryProviders({
        codex: [{ id: "5h", label: "5h limit", remaining: 0.82, resetsAt: "2026-11-29T08:00:00Z" }],
        "claude-code": [],
      })
      const snapshot: SuperSnapshot = { ...baseSnapshot, tickets: [] }
      return { args, snapshot, open }
    },
    template: '<div class="flex min-h-40 items-end p-4"><ProjectModelMenu v-bind="args" :snapshot="snapshot" v-model:open="open" /></div>',
  }),
}
