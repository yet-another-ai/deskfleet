<script setup lang="ts">
import type { ConversationStep } from "../../services/agent-conversation.ts"
import AgentProtocolActivity from "./AgentProtocolActivity.vue"

const compactionRunningStep: ConversationStep = {
  id: "compact",
  kind: "compaction",
  compaction: {
    compactionId: "compact-1",
    status: "in_progress",
    summary: [{ type: "text", text: "Keeping the implementation decisions and unfinished checks." }],
  },
}

const compactionCompletedStep: ConversationStep = {
  id: "compact",
  kind: "compaction",
  compaction: {
    compactionId: "compact-1",
    status: "completed",
    summary: [{ type: "text", text: "**Context retained**\n\n- Keep the existing machine registration boundary.\n- Implement the remaining protocol cards.\n- Run the focused component tests." }],
  },
}

const compactionFailedStep: ConversationStep = {
  id: "compact",
  kind: "compaction",
  compaction: {
    compactionId: "compact-1",
    status: "failed",
    error: "The provider could not compact the context. Try again after the current request finishes.",
  },
}

const structuredPlanMarkdownStep: ConversationStep = {
  id: "plan",
  kind: "structured_plan",
  plan: {
    type: "markdown",
    planId: "implementation",
    content: "## Implement session extensions\n\n1. Preserve provider session IDs.\n2. Render plans and child sessions.\n3. Verify replay and reconnection.",
  },
}

const structuredPlanItemsStep: ConversationStep = {
  id: "plan-items",
  kind: "structured_plan",
  plan: {
    type: "items",
    planId: "implementation",
    entries: [
      { content: "Preserve provider session IDs", status: "completed", priority: "high" },
      { content: "Render plans and child sessions", status: "in_progress", priority: "medium" },
      { content: "Verify replay and reconnection", status: "pending", priority: "medium" },
    ],
  },
}

const childSessionLabels = {
  parent: "Implementation",
  child: "Protocol review",
}

const childSessionStep: ConversationStep = {
  id: "child",
  kind: "subagent",
  session: {
    sessionId: "child",
    title: "Protocol review",
    description: "Check event ordering and session isolation",
    state: { state: "running" },
  },
  steps: [
    {
      id: "task",
      kind: "session_message",
      message: {
        messageId: "request-1",
        senderSessionId: "parent",
        recipientSessionId: "child",
        content: [{ type: "text", text: "Review the session projection changes and report any ordering problems." }],
      },
    },
    {
      id: "tool",
      kind: "tool",
      tool: {
        toolCallId: "read",
        title: "Read conversation-projector.ts",
        kind: "read",
        status: "completed",
      },
    },
    {
      id: "answer",
      kind: "message",
      role: "assistant",
      content: [{ type: "text", text: "Child messages now stay in their own transcript. I am checking plan removal during replay." }],
    },
  ],
}
</script>

<template>
  <Story title="Domain/Agent Session/AgentProtocolActivity">
    <Variant title="Compaction Running">
      <AgentProtocolActivity :step="compactionRunningStep" live />
    </Variant>

    <Variant title="Compaction Completed">
      <AgentProtocolActivity :step="compactionCompletedStep" :live="false" locate-entry="compact" />
    </Variant>

    <Variant title="Compaction Failed">
      <AgentProtocolActivity :step="compactionFailedStep" :live="false" />
    </Variant>

    <Variant title="Structured Plan Markdown">
      <AgentProtocolActivity :step="structuredPlanMarkdownStep" live />
    </Variant>

    <Variant title="Structured Plan Items">
      <AgentProtocolActivity :step="structuredPlanItemsStep" live />
    </Variant>

    <Variant title="Child Session">
      <AgentProtocolActivity :step="childSessionStep" :session-labels="childSessionLabels" live />
    </Variant>
  </Story>
</template>
