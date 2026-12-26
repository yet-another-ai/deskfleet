<script setup lang="ts">
import type { ScheduleRun } from "@deskfleet/client/schedules"

defineProps<{ state: ScheduleRun["state"]; outcome?: ScheduleRun["outcome"] }>()
const OUTCOME: Record<NonNullable<ScheduleRun["outcome"]>, string> = {
  reported_success: "bg-ui-success",
  reported_failure: "bg-ui-danger",
  reported_blocked: "bg-ui-warning",
  unverified: "bg-ui-text-faint",
}
const TONE: Record<ScheduleRun["state"], string> = {
  claimed: "bg-ui-accent",
  running: "bg-ui-accent",
  completed: "bg-ui-success",
  failed: "bg-ui-danger",
  interrupted: "bg-ui-warning",
  skipped: "bg-ui-text-faint",
}
</script>

<template>
  <span class="shrink-0 rounded-full" :class="outcome ? OUTCOME[outcome] : TONE[state]" aria-hidden="true" />
</template>
