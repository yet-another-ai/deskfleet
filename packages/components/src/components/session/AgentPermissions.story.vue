<script setup lang="ts">
import type { AgentPermission } from "@deskfleet/protocol/agent"
import { computed, defineComponent, h, ref, watch } from "vue"
import { storyPermission } from "../../../histoire/fixtures.ts"
import AgentPermissions from "./AgentPermissions.vue"

const permissionPool: AgentPermission[] = [
  storyPermission,
  {
    id: "perm-2",
    sessionId: "sess-1",
    runGeneration: 1,
    turnId: "turn-1",
    state: "pending",
    createdAt: "2026-10-29T14:20:05Z",
    request: {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-edit-1",
        title: "Edit packages/components/src/styles.css",
        kind: "edit",
        status: "pending",
        locations: [{ path: "/workspace/deskfleet/packages/components/src/styles.css", line: 42 }],
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow_conversation", name: "Always allow edits in this conversation", kind: "allow_always" },
        { optionId: "allow_project", name: "Always allow edits in this workspace", kind: "allow_always" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
        { optionId: "reject_always", name: "Always reject edits to styles.css", kind: "reject_always" },
      ],
    },
  },
  {
    id: "perm-3",
    sessionId: "sess-1",
    runGeneration: 1,
    turnId: "turn-1",
    state: "pending",
    createdAt: "2026-10-29T14:20:10Z",
    request: {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-mcp-1",
        title: "deskfleet_remote_mcp_call",
        kind: "other",
        status: "pending",
        rawInput: {
          machineId: "machine-2",
          serverId: "mcp-2",
          name: "github.list_pull_requests",
          arguments: { state: "open" },
        },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    },
  },
  {
    id: "perm-4",
    sessionId: "sess-1",
    runGeneration: 1,
    turnId: "turn-1",
    state: "pending",
    createdAt: "2026-10-29T14:20:15Z",
    request: {
      sessionId: "sess-1",
      toolCall: {
        toolCallId: "tc-push-1",
        title: "git push origin style/composer-footer-icons",
        kind: "execute",
        status: "pending",
        rawInput: { command: "pnpm --filter @deskfleet/desktop test AgentSessionControls AgentFlow && pnpm --filter @deskfleet/web typecheck && git push origin style/composer-footer-icons" },
      },
      options: [
        { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject_once", name: "Reject", kind: "reject_once" },
      ],
    },
  },
]

interface PermissionsState {
  count: number
  disabled: boolean
}

function makeState(overrides: Partial<PermissionsState> = {}): PermissionsState {
  return {
    count: 1,
    disabled: false,
    ...overrides,
  }
}

const PermissionsHarness = defineComponent({
  name: "AgentPermissionsStoryHarness",
  props: {
    count: { type: Number, required: true },
    disabled: { type: Boolean, required: true },
  },
  setup(props) {
    const answered = ref<string[]>([])
    watch(() => props.count, () => {
      answered.value = []
    })
    const permissions = computed(() =>
      permissionPool.slice(0, props.count).filter(item => !answered.value.includes(item.id)),
    )
    const respond = (id: string) => {
      answered.value = [...answered.value, id]
    }
    return () => h(AgentPermissions, {
      permissions: permissions.value,
      disabled: props.disabled,
      onRespond: respond,
    })
  },
})
</script>

<template>
  <Story title="Domain/Agent Session/AgentPermissions" auto-props-disabled>
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <PermissionsHarness :count="state.count" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.count" title="Count" :min="0" :max="permissionPool.length" :step="1" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Multiple Pending" :init-state="() => makeState({ count: 3, disabled: false })">
      <template #default="{ state }">
        <PermissionsHarness :count="state.count" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.count" title="Count" :min="0" :max="permissionPool.length" :step="1" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ count: 1, disabled: true })">
      <template #default="{ state }">
        <PermissionsHarness :count="state.count" :disabled="state.disabled" />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.count" title="Count" :min="0" :max="permissionPool.length" :step="1" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
