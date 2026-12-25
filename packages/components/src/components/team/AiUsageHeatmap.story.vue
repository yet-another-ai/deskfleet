<script setup lang="ts">
import type { AiUsageDay } from "@deskfleet/client/ai-usage"
import AiUsageHeatmap from "./AiUsageHeatmap.vue"

function buildHeatmapDays(): AiUsageDay[] {
  const start = Date.UTC(2026, 7, 3) // Monday
  return Array.from({ length: 90 }, (_, index) => {
    const date = new Date(start + index * 86_400_000).toISOString().slice(0, 10)
    const active = index % 4 !== 0
    const unreported = index === 72
    const totalTokens = !active || unreported ? 0 : ((index * 137_000) % 1_400_000) + 80_000
    const turnCount = active ? ((index * 7) % 45) + 4 : 0
    return {
      date,
      totalTokens,
      turnCount,
      reportedTurnCount: unreported ? 0 : turnCount,
    }
  })
}

const sampleDays = buildHeatmapDays()

interface HeatmapState {
  selected: string | undefined
}

function initState(): HeatmapState {
  return {
    selected: "2026-10-29",
  }
}

function toggleDate(state: HeatmapState, date: string) {
  state.selected = state.selected === date ? undefined : date
}
</script>

<template>
  <Story title="Domain/Charts & Visualizations/AiUsageHeatmap" auto-props-disabled>
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <AiUsageHeatmap
          :days="sampleDays"
          from="2026-09-30"
          to="2026-10-31"
          :selected="state.selected"
          @select="toggleDate(state, $event)"
        />
      </template>
    </Variant>
  </Story>
</template>
