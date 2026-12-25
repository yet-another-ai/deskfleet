<script setup lang="ts">
import type { AgentElicitation } from "@deskfleet/protocol/agent"
import type { CursorPlanApproval } from "@deskfleet/protocol/agents/cursor"
import { storyPlanApproval } from "../../../histoire/fixtures.ts"
import AgentPlanApproval from "./AgentPlanApproval.vue"

const basePlan: CursorPlanApproval = {
  name: "Introduce Story 10 for @deskfleet/components",
  overview: "Configure Story with UnoCSS, Vue I18n, and mock stores, then add stories for all reusable components.",
  plan: "1. Setup `histoire.config.ts` and `histoire/setup.browser.ts`.\n2. Provide seeded Pinia stores and mock Desktop API.\n3. Add stories covering props and state variants for every component.",
  todos: [
    { id: "todo-1", content: "Configure Story Vite plugins", status: "completed" },
    { id: "todo-2", content: "Seed Pinia and AccountSession fixtures", status: "in_progress" },
    { id: "todo-3", content: "Create stories for all component categories", status: "pending" },
  ],
  isProject: false,
}

const acceptedElicitation: AgentElicitation = {
  ...storyPlanApproval,
  id: "elic-plan-accepted",
  state: "resolved",
  actor: { kind: "user", userId: "user-1" },
  response: {
    action: "accept",
    content: {},
  },
}
</script>

<template>
  <Story title="Domain/Agent Session/AgentPlanApproval">
    <Variant title="Pending Approval">
      <AgentPlanApproval :elicitation="storyPlanApproval" :plan="basePlan" :disabled="false" />
    </Variant>

    <Variant title="Accepted">
      <AgentPlanApproval :elicitation="acceptedElicitation" :plan="basePlan" :disabled="false" />
    </Variant>
  </Story>
</template>
