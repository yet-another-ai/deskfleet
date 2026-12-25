<script setup lang="ts">
import type { AgentUsage as AgentUsageUpdate } from "../../services/agent-usage.ts"
import AgentUsage from "./AgentUsage.vue"

interface AgentUsageState {
  used: number
  size: number
  costAmount: number
  costCurrency: string
}

function makeState(overrides: Partial<AgentUsageState> = {}): AgentUsageState {
  return {
    used: 48_000,
    size: 200_000,
    costAmount: 0.1425,
    costCurrency: "USD",
    ...overrides,
  }
}

function buildUsage(state: AgentUsageState): AgentUsageUpdate {
  return {
    sessionUpdate: "usage_update",
    used: state.used,
    size: state.size,
    cost: {
      amount: state.costAmount,
      currency: state.costCurrency,
    },
  }
}
</script>

<template>
  <Story title="Domain/Charts & Visualizations/AgentUsage">
    <Variant title="Normal Usage" :init-state="() => makeState()">
      <template #default="{ state }">
        <AgentUsage :usage="buildUsage(state)" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.used" title="Used Tokens" :step="1000" />
        <HstNumber v-model="state.size" title="Context Size" :step="10000" />
        <HstNumber v-model="state.costAmount" title="Cost Amount" :step="0.01" />
        <HstText v-model="state.costCurrency" title="Currency" />
      </template>
    </Variant>

    <Variant
      title="High Warning Usage"
      :init-state="() => makeState({ used: 188_500, size: 200_000, costAmount: 1.92, costCurrency: 'USD' })"
    >
      <template #default="{ state }">
        <AgentUsage :usage="buildUsage(state)" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.used" title="Used Tokens" :step="1000" />
        <HstNumber v-model="state.size" title="Context Size" :step="10000" />
        <HstNumber v-model="state.costAmount" title="Cost Amount" :step="0.01" />
        <HstText v-model="state.costCurrency" title="Currency" />
      </template>
    </Variant>
  </Story>
</template>
