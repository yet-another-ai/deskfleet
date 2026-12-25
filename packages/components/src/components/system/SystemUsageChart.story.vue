<script setup lang="ts">
import SystemUsageChart from "./SystemUsageChart.vue"

function createSteadySamples() {
  const now = Date.now()
  return Array.from({ length: 20 }, (_, index) => ({
    time: now - (19 - index) * 2_000,
    cpu: 24 + ((index * 9) % 35),
    memory: 58 + ((index * 3) % 12),
  }))
}

interface UsageChartState {
  active: boolean
}

function initState(): UsageChartState {
  return {
    active: true,
  }
}

const steadySamples = createSteadySamples()
</script>

<template>
  <Story title="Domain/Charts & Visualizations/SystemUsageChart">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <SystemUsageChart :samples="steadySamples" :active="state.active" />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.active" title="Active" />
      </template>
    </Variant>

    <Variant title="Empty Samples" auto-props-disabled>
      <SystemUsageChart :samples="[]" :active="true" />
    </Variant>
  </Story>
</template>
