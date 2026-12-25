<script setup lang="ts">
import type { ScheduleRun } from "@deskfleet/client/schedules"
import ScheduleRunDot from "./ScheduleRunDot.vue"

const states = ["claimed", "running", "completed", "failed", "interrupted", "skipped"] as const

interface ScheduleRunDotState {
  state: ScheduleRun["state"]
}

function initState(): ScheduleRunDotState {
  return {
    state: "completed",
  }
}
</script>

<template>
  <Story title="Foundational/Display & Badges/ScheduleRunDot">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="inline-flex items-center gap-2 text-sm">
          <ScheduleRunDot :state="state.state" class="h-2.5 w-2.5" />
          <span>{{ state.state }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.state" title="State" :options="[...states]" />
      </template>
    </Variant>

    <Variant title="All States Comparison" auto-props-disabled>
      <div class="flex flex-wrap items-center gap-4 text-sm">
        <div v-for="runState in states" :key="runState" class="flex items-center gap-2">
          <ScheduleRunDot :state="runState" class="h-2.5 w-2.5" />
          <span>{{ runState }}</span>
        </div>
      </div>
    </Variant>
  </Story>
</template>
