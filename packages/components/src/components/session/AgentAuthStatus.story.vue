<script setup lang="ts">
import type { AgentAuthStatus as AgentAuthStatusValue, AgentLiveNotice } from "@deskfleet/protocol/agent-live"
import AgentAuthStatus from "./AgentAuthStatus.vue"
import AgentLiveNotices from "./AgentLiveNotices.vue"

const connectedStatus: AgentAuthStatusValue = {
  kind: "account",
  label: "Signed in with Claude",
  account: {
    email: "developer@example.com",
    organization: "Workspace",
    plan: "Team",
  },
}

const signedOutStatus: AgentAuthStatusValue = {
  kind: "none",
  label: "Not signed in",
  detail: "Sign in with the agent CLI to continue.",
}

const notices: AgentLiveNotice[] = [
  {
    id: "rate-limit",
    severity: "warning",
    title: "Approaching the context limit",
    description: "The agent will compact the conversation before continuing.",
  },
]
</script>

<template>
  <Story title="Domain/Agent Session/AgentAuthStatus">
    <Variant title="Connected With Notice" auto-props-disabled>
      <div class="max-w-3xl p-6">
        <AgentAuthStatus :status="connectedStatus" />
        <AgentLiveNotices :notices="notices" />
      </div>
    </Variant>

    <Variant title="Signed Out">
      <AgentAuthStatus :status="signedOutStatus" />
    </Variant>
  </Story>
</template>
