<script setup lang="ts">
import AgentPlan from "./AgentPlan.vue"

const defaultEntries = [
  { content: "Configure Story 10 Vite builder and UnoCSS plugin", status: "completed" },
  { content: "Create stories for session and details components", status: "in_progress" },
  { content: "Run Story build verification", status: "pending" },
]

const cancelledEntries = [
  { content: "Inspect provider capabilities", status: "completed" },
  { content: "Replace the existing session store", status: "completed", _meta: { cursor: { status: "cancelled" } } },
  { content: "Keep the current ownership model", status: "in_progress" },
]
</script>

<template>
  <Story title="Domain/Agent Session/AgentPlan">
    <Variant title="Default">
      <AgentPlan :entries="defaultEntries" />
    </Variant>

    <Variant title="Cancelled Todo">
      <AgentPlan :entries="cancelledEntries" />
    </Variant>
  </Story>
</template>
