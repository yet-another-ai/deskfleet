<script setup lang="ts">
import SystemMetricCard from "./SystemMetricCard.vue"

interface MetricCardState {
  metric: "cpu" | "memory" | "swap" | "battery"
  label: string
  value: string
  unit: string
  detail: string
  warning: string
}

function initState(): MetricCardState {
  return {
    metric: "cpu",
    label: "CPU Usage",
    value: "34.2",
    unit: "%",
    detail: "16 logical cores",
    warning: "",
  }
}
</script>

<template>
  <Story title="Foundational/Display & Badges/SystemMetricCard">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <SystemMetricCard
          :metric="state.metric"
          :label="state.label"
          :value="state.value"
          :unit="state.unit"
          :detail="state.detail"
          :warning="state.warning || undefined"
        />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.metric" title="Metric" :options="['cpu', 'memory', 'swap', 'battery']" />
        <HstText v-model="state.label" title="Label" />
        <HstText v-model="state.value" title="Value" />
        <HstText v-model="state.unit" title="Unit" />
        <HstText v-model="state.detail" title="Detail" />
        <HstText v-model="state.warning" title="Warning" />
      </template>
    </Variant>

    <Variant title="High Usage Warning" auto-props-disabled>
      <SystemMetricCard
        metric="cpu"
        label="CPU Usage"
        value="92.8"
        unit="%"
        detail="16 logical cores"
        warning="High usage"
      />
    </Variant>

    <Variant title="Metric Grid Comparison" auto-props-disabled>
      <div class="grid gap-3 sm:grid-cols-3">
        <SystemMetricCard metric="cpu" label="CPU" value="28.4" unit="%" detail="16 logical cores" />
        <SystemMetricCard metric="memory" label="Memory" value="88.5" unit="%" detail="56.6 GB of 64.0 GB used" warning="High usage" />
        <SystemMetricCard metric="swap" label="Swap" value="1.2" unit="GB" detail="8.0 GB total" />
      </div>
    </Variant>
  </Story>
</template>
