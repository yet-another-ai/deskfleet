<script setup lang="ts">
import type { AgentQuotaItem } from "@deskfleet/client/agent-configuration"
import type { SuperSnapshot } from "@deskfleet/protocol/super-agent"
import { defineComponent, h, onScopeDispose, ref, type PropType } from "vue"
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

function seedStoryProviders(quotaByProvider: Record<string, AgentQuotaItem[]>): () => void {
  const providers = useProvidersStore()
  const agents = useAgentSessionsStore()
  const previousProviders = providers.providers
  const previousCachedAgentUsage = agents.cachedAgentUsage
  const previousAgentUsage = agents.agentUsage
  providers.providers = [
    { id: "codex", name: "Codex", template: "codex", icon: "openai" },
    { id: "claude-code", name: "Claude Code", template: "claude-code", icon: "claude" },
    { id: "dsh", name: "DeepSeek Harness", template: "deepseek-harness" },
    { id: "antigravity", name: "Antigravity", template: "antigravity" },
  ]
  providers.ready = providers.loaded = true
  agents.cachedAgentUsage = () => null
  agents.agentUsage = async id => quotaByProvider[id] ?? []
  return () => {
    providers.providers = previousProviders
    agents.cachedAgentUsage = previousCachedAgentUsage
    agents.agentUsage = previousAgentUsage
  }
}

const noopSave = async () => true

const ProjectModelMenuHarness = defineComponent({
  name: "ProjectModelMenuHarness",
  props: {
    snapshot: { type: Object as PropType<SuperSnapshot>, required: true },
    quotas: { type: Object as PropType<Record<string, AgentQuotaItem[]>>, required: true },
    touch: { type: Boolean, default: false },
    containerClass: { type: String, default: "flex min-h-96 items-end p-6" },
  },
  setup(props) {
    const open = ref(false)
    const restore = seedStoryProviders(props.quotas)
    onScopeDispose(restore)
    return () =>
      h("div", { class: props.containerClass }, [
        h(ProjectModelMenu, {
          snapshot: props.snapshot,
          workers: props.snapshot.workerProviders ?? [],
          save: noopSave,
          touch: props.touch,
          open: open.value,
          "onUpdate:open": (value: boolean) => {
            open.value = value
          },
        }),
      ])
  },
})

const SameProviderParityHarness = defineComponent({
  name: "SameProviderParityHarness",
  setup() {
    const open = ref(false)
    const restore = seedStoryProviders({
      "claude-code": [
        { id: "five_hour", label: "5-hour limit", remaining: 0.78, resetsAt: "2026-11-29T06:30:00Z" },
        { id: "seven_day", label: "Weekly · all models", remaining: 0.54, resetsAt: "2026-12-02T00:00:00Z" },
      ],
    })
    onScopeDispose(restore)
    const snapshot: SuperSnapshot = {
      ...baseSnapshot,
      coordinator: "claude-code",
      provider: "claude-code",
      tickets: [],
    }
    return () =>
      h("div", { class: "flex min-h-96 items-end gap-8 p-6" }, [
        h("div", { class: "flex flex-col gap-2" }, [
          h("span", { class: "text-xs text-ui-text-muted" }, "SA Session"),
          h(ProjectModelMenu, {
            snapshot,
            workers: snapshot.workerProviders ?? [],
            save: noopSave,
            open: open.value,
            "onUpdate:open": (value: boolean) => {
              open.value = value
            },
          }),
        ]),
        h("div", { class: "flex flex-col gap-2" }, [
          h("span", { class: "text-xs text-ui-text-muted" }, "Execution Session"),
          h(AgentConfigurationSelector, {
            workspaceId: "ws-1",
            providerId: "claude-code",
          }),
        ]),
      ])
  },
})

const twoRoleQuotas: Record<string, AgentQuotaItem[]> = {
  codex: [
    { id: "5h", label: "5h limit", remaining: 0.82, resetsAt: "2026-11-29T08:00:00Z" },
    { id: "weekly", label: "Weekly limit", remaining: 0.64, resetsAt: "2026-12-04T00:00:00Z" },
  ],
  "claude-code": [
    { id: "five_hour", label: "5-hour limit", remaining: 0.78, resetsAt: "2026-11-29T06:30:00Z" },
    { id: "seven_day", label: "Weekly · all models", remaining: 0.18, resetsAt: "2026-12-02T00:00:00Z" },
  ],
}

const unsupportedCoordinatorSnapshot: SuperSnapshot = {
  ...baseSnapshot,
  coordinator: "dsh",
  provider: "claude-code",
}

const unsupportedCoordinatorQuotas: Record<string, AgentQuotaItem[]> = {
  "claude-code": [],
  antigravity: [
    { id: "gemini-weekly", label: "Weekly Limit Remaining", group: "Gemini Models", remaining: 0.32 },
  ],
}

const touchBottomSheetSnapshot: SuperSnapshot = {
  ...baseSnapshot,
  tickets: [],
}

const touchBottomSheetQuotas: Record<string, AgentQuotaItem[]> = {
  codex: [{ id: "5h", label: "5h limit", remaining: 0.82, resetsAt: "2026-11-29T08:00:00Z" }],
  "claude-code": [],
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/ProjectModelMenu" auto-props-disabled>
    <Variant title="Two Role Cards">
      <ProjectModelMenuHarness :snapshot="baseSnapshot" :quotas="twoRoleQuotas" />
    </Variant>

    <Variant title="Same Provider Two Cards And Execution Parity">
      <SameProviderParityHarness />
    </Variant>

    <Variant title="Unsupported Coordinator And Empty Executor">
      <ProjectModelMenuHarness
        :snapshot="unsupportedCoordinatorSnapshot"
        :quotas="unsupportedCoordinatorQuotas"
      />
    </Variant>

    <Variant title="Touch Bottom Sheet">
      <ProjectModelMenuHarness
        :snapshot="touchBottomSheetSnapshot"
        :quotas="touchBottomSheetQuotas"
        touch
        container-class="flex min-h-40 items-end p-4"
      />
    </Variant>
  </Story>
</template>
