<script setup lang="ts">
import type { AgentElicitation as AgentElicitationValue } from "@deskfleet/protocol/agent"
import { storyElicitation } from "../../../histoire/fixtures.ts"
import AgentElicitation from "./AgentElicitation.vue"

const pendingUrlConsent: AgentElicitationValue = {
  id: "elic-url-1",
  sessionId: "sess-1",
  runGeneration: 1,
  turnId: "turn-1",
  state: "pending",
  createdAt: "2026-10-29T14:25:00Z",
  request: {
    sessionId: "sess-1",
    toolCallId: "tc-oauth-1",
    mode: "url",
    message: "Authenticate with GitHub to inspect pull request checks.",
    url: "https://github.com/login/oauth/authorize?client_id=demo",
  },
}

const resolvedAccepted: AgentElicitationValue = {
  ...storyElicitation,
  id: "elic-resolved-1",
  state: "resolved",
  resolvedAt: "2026-10-29T14:22:30Z",
  actor: { kind: "user", userId: "user-1" },
  response: {
    action: "accept",
    content: {
      environment: "development",
      includeTests: true,
    },
  },
}

const grokPlanInterview: AgentElicitationValue = {
  ...storyElicitation,
  request: {
    ...storyElicitation.request,
    _meta: { deskfleet: { grokPlanInterview: true } },
  },
}
</script>

<template>
  <Story title="Domain/Agent Session/AgentElicitation">
    <Variant title="Pending Form">
      <AgentElicitation :elicitation="storyElicitation" :disabled="false" />
    </Variant>

    <Variant title="Pending URL Consent">
      <AgentElicitation :elicitation="pendingUrlConsent" :disabled="false" />
    </Variant>

    <Variant title="Resolved Accepted">
      <AgentElicitation :elicitation="resolvedAccepted" :disabled="false" />
    </Variant>

    <Variant title="Grok Plan Interview">
      <AgentElicitation :elicitation="grokPlanInterview" :disabled="false" />
    </Variant>
  </Story>
</template>
