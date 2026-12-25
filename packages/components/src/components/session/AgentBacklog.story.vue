<script setup lang="ts">
import type { AgentInput } from "@deskfleet/protocol/agent"
import { computed, defineComponent, h, ref, watch } from "vue"
import AgentBacklog from "./AgentBacklog.vue"

const pendingPool: AgentInput[] = [
  {
    id: "inp-pending-1",
    sessionId: "sess-1",
    submissionCommandId: "cmd-10",
    author: { kind: "user", userId: "user-1" },
    content: [{ type: "text", text: "Add dark mode and Chinese locale switchers to the Story toolbar." }],
    acceptedSeq: "10",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:23:00Z",
  },
  {
    id: "inp-pending-2",
    sessionId: "sess-1",
    submissionCommandId: "cmd-11",
    author: { kind: "user", userId: "user-2" },
    content: [{ type: "text", text: "/compact" }],
    acceptedSeq: "11",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:24:00Z",
  },
  {
    id: "inp-pending-3",
    sessionId: "sess-1",
    submissionCommandId: "cmd-12",
    author: { kind: "user", userId: "user-1" },
    content: [{ type: "text", text: "Verify mobile swipe gestures do not hijack horizontally scrollable diffs." }],
    acceptedSeq: "12",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:25:00Z",
  },
  {
    id: "inp-pending-4",
    sessionId: "sess-1",
    submissionCommandId: "cmd-13",
    author: { kind: "user", userId: "user-3" },
    content: [{ type: "text", text: "Run typecheck across @deskfleet/web and @deskfleet/desktop before pushing." }],
    acceptedSeq: "13",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:26:00Z",
  },
  {
    id: "inp-pending-5",
    sessionId: "sess-1",
    submissionCommandId: "cmd-14",
    author: { kind: "user", userId: "user-2" },
    content: [{ type: "text", text: "Update the changelog summary with the composer icon sizing tweaks." }],
    acceptedSeq: "14",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:27:00Z",
  },
  {
    id: "inp-pending-6",
    sessionId: "sess-1",
    submissionCommandId: "cmd-15",
    author: { kind: "user", userId: "user-1" },
    content: [{ type: "text", text: "Squash the WIP commits and open a draft PR with before/after screenshots." }],
    acceptedSeq: "15",
    state: "pending",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:28:00Z",
  },
]

const failedPool: AgentInput[] = [
  {
    id: "inp-failed-1",
    sessionId: "sess-1",
    submissionCommandId: "cmd-20",
    author: { kind: "user", userId: "user-1" },
    content: [{ type: "text", text: "Run the visual regression suite across all viewports." }],
    acceptedSeq: "20",
    state: "failed",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:29:00Z",
    error: "Provider session disconnected while dispatching prompt.",
  },
  {
    id: "inp-failed-2",
    sessionId: "sess-1",
    submissionCommandId: "cmd-21",
    author: { kind: "user", userId: "user-2" },
    content: [{ type: "text", text: "Upload the verification bundle to the staging artifact bucket." }],
    acceptedSeq: "21",
    state: "failed",
    requestedDelivery: "backlog",
    createdAt: "2026-10-29T14:30:00Z",
    error: "Timed out waiting for daemon acknowledgement.",
  },
]

interface BacklogState {
  pendingCount: number
  failedCount: number
  canSteer: boolean
  disabled: boolean
}

function makeState(overrides: Partial<BacklogState> = {}): BacklogState {
  return {
    pendingCount: 2,
    failedCount: 0,
    canSteer: true,
    disabled: false,
    ...overrides,
  }
}

const BacklogHarness = defineComponent({
  name: "AgentBacklogStoryHarness",
  props: {
    pendingCount: { type: Number, required: true },
    failedCount: { type: Number, required: true },
    canSteer: { type: Boolean, required: true },
    disabled: { type: Boolean, required: true },
  },
  setup(props) {
    const dismissed = ref<string[]>([])
    watch(() => [props.pendingCount, props.failedCount], () => {
      dismissed.value = []
    })
    const inputs = computed(() => [
      ...pendingPool.slice(0, props.pendingCount),
      ...failedPool.slice(0, props.failedCount),
    ].filter(item => !dismissed.value.includes(item.id)))
    const dismiss = (id: string) => {
      dismissed.value = [...dismissed.value, id]
    }
    return () => h(AgentBacklog, {
      inputs: inputs.value,
      canSteer: props.canSteer,
      disabled: props.disabled,
      onSteer: dismiss,
      onWithdraw: dismiss,
      onRetry: dismiss,
    })
  },
})
</script>

<template>
  <Story title="Domain/Agent Session/AgentBacklog" auto-props-disabled>
    <Variant title="Pending Queue" :init-state="() => makeState()">
      <template #default="{ state }">
        <BacklogHarness
          :pending-count="state.pendingCount"
          :failed-count="state.failedCount"
          :can-steer="state.canSteer"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.pendingCount" title="Pending Count" :min="0" :max="pendingPool.length" :step="1" />
        <HstSlider v-model="state.failedCount" title="Failed Count" :min="0" :max="failedPool.length" :step="1" />
        <HstCheckbox v-model="state.canSteer" title="Can Steer" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Single Pending" :init-state="() => makeState({ pendingCount: 1, failedCount: 0 })">
      <template #default="{ state }">
        <BacklogHarness
          :pending-count="state.pendingCount"
          :failed-count="state.failedCount"
          :can-steer="state.canSteer"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.pendingCount" title="Pending Count" :min="0" :max="pendingPool.length" :step="1" />
        <HstSlider v-model="state.failedCount" title="Failed Count" :min="0" :max="failedPool.length" :step="1" />
        <HstCheckbox v-model="state.canSteer" title="Can Steer" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="With Failed Input" :init-state="() => makeState({ pendingCount: 2, failedCount: 1 })">
      <template #default="{ state }">
        <BacklogHarness
          :pending-count="state.pendingCount"
          :failed-count="state.failedCount"
          :can-steer="state.canSteer"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.pendingCount" title="Pending Count" :min="0" :max="pendingPool.length" :step="1" />
        <HstSlider v-model="state.failedCount" title="Failed Count" :min="0" :max="failedPool.length" :step="1" />
        <HstCheckbox v-model="state.canSteer" title="Can Steer" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
