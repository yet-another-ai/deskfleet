<script setup lang="ts">
import type { SessionActivity } from "../../services/agent-conversation.ts"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"

interface WorkingIndicatorState {
  state: SessionActivity | "archiving"
  theme: string
}

function initState(): WorkingIndicatorState {
  return {
    state: "working",
    theme: "",
  }
}
</script>

<template>
  <Story title="Foundational/Display & Badges/SessionWorkingIndicator">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-60 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-ui-surface border border-ui-border text-sm">
          <span class="truncate">Add Story for UI components</span>
          <SessionWorkingIndicator :state="state.state" :theme="state.theme || undefined" />
        </div>
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.state" title="State" :options="['working', 'permission', 'question', 'archiving']" />
        <HstText v-model="state.theme" title="Theme" />
      </template>
    </Variant>

    <Variant title="Christmas" auto-props-disabled>
      <div class="w-60 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-ui-surface border border-ui-border text-sm">
        <span class="truncate">Add Story for UI components</span>
        <SessionWorkingIndicator theme="christmas" />
      </div>
    </Variant>

    <Variant title="Permission" auto-props-disabled>
      <div class="w-60 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-ui-surface border border-ui-border text-sm">
        <span class="truncate">Add Story for UI components</span>
        <SessionWorkingIndicator state="permission" />
      </div>
    </Variant>

    <Variant title="Question" auto-props-disabled>
      <div class="w-60 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-ui-surface border border-ui-border text-sm">
        <span class="truncate">Add Story for UI components</span>
        <SessionWorkingIndicator state="question" />
      </div>
    </Variant>

    <Variant title="Archiving" auto-props-disabled>
      <div class="w-60 flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-ui-surface border border-ui-border text-sm">
        <span class="truncate">Add Story for UI components</span>
        <SessionWorkingIndicator state="archiving" />
      </div>
    </Variant>
  </Story>
</template>
