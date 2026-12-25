<script setup lang="ts">
import type { ConversationResponse, ConversationTool } from "../../services/agent-conversation.ts"
import { storyPermission } from "../../../histoire/fixtures.ts"
import desktopScreenshot from "../../../../../docs/content/public/demo-desktop-light.png?inline"
import AgentResponse from "./AgentResponse.vue"

const remoteOperationTool: ConversationTool = {
  toolCallId: "remote-click",
  title: "mcp__deskfleet__deskfleet_remote_mcp_call",
  status: "in_progress",
  rawInput: {
    machineId: "machine-3",
    serverId: "auv",
    name: "invoke",
    arguments: { command_id: "input.click", inputs: { x: "420", y: "260" } },
  },
}

const remoteScreenshotTool: ConversationTool = {
  toolCallId: "remote-screenshot",
  title: "mcp.deskfleet.deskfleet_remote_mcp_call",
  status: "completed",
  rawInput: {
    server: "deskfleet",
    tool: "deskfleet_remote_mcp_call",
    arguments: {
      machineId: "machine-1",
      serverId: "auv",
      name: "artifact_read_image",
      arguments: { run_id: "capture-run", artifact_id: "screenshot" },
    },
  },
  rawOutput: {
    result: {
      content: [{ type: "image", mimeType: "image/png", data: desktopScreenshot.split(",")[1]! }],
    },
    error: null,
  },
}

const completedResponse: ConversationResponse = {
  id: "resp-1",
  kind: "response",
  turnId: "turn-1",
  startedAt: "2026-10-29T14:00:06Z",
  endedAt: "2026-10-29T14:00:48Z",
  live: false,
  last: true,
  turn: {
    id: "turn-1",
    state: "completed",
    startedAt: "2026-10-29T14:00:06Z",
    endedAt: "2026-10-29T14:00:48Z",
  },
  steps: [
    {
      id: "step-thought-1",
      kind: "message",
      role: "thought",
      turnId: "turn-1",
      content: [{ type: "text", text: "Checking existing component props and Pinia store dependencies." }],
    },
    {
      id: "step-tool-1",
      kind: "tool",
      turnId: "turn-1",
      tool: {
        toolCallId: "tc-read-1",
        title: "Read packages/components/uno.config.ts",
        kind: "read",
        status: "completed",
        locations: [{ path: "/workspace/deskfleet/packages/components/uno.config.ts", line: 1 }],
      },
    },
    {
      id: "step-plan-1",
      kind: "plan",
      turnId: "turn-1",
      entries: [
        { content: "Inspect UnoCSS config and theme tokens", status: "completed" },
        { content: "Generate CSF3 story files", status: "completed" },
      ],
    },
    {
      id: "step-answer-1",
      kind: "message",
      role: "assistant",
      turnId: "turn-1",
      content: [
        {
          type: "text",
          text: "I have inspected the component hierarchy and generated CSF3 stories for the Session and Details categories.",
        },
      ],
    },
  ],
}

const remoteComputerResponse: ConversationResponse = {
  ...completedResponse,
  steps: [
    ...completedResponse.steps.slice(0, 2),
    { id: "remote-operation", kind: "tool", tool: { ...remoteOperationTool, status: "completed" } },
    { id: "remote-screenshot", kind: "tool", tool: remoteScreenshotTool },
    { id: "remote-answer", kind: "message", role: "assistant", content: [{ type: "text", text: "The remote operation is complete. Here is the returned screenshot." }] },
  ],
}

const completedWithToolResultResponse: ConversationResponse = {
  ...completedResponse,
  steps: [
    ...completedResponse.steps.slice(0, 2),
    { id: "progress", kind: "message", role: "assistant", content: [{ type: "text", text: "The change is in place. I'll run the Session tests." }] },
    { id: "test-thought", kind: "message", role: "thought", content: [{ type: "text", text: "Check the component regressions before finishing." }] },
    { id: "test", kind: "tool", tool: { toolCallId: "test", title: "Run Session component tests", kind: "execute", status: "completed", rawInput: "pnpm test", rawOutput: "Test Files  3 passed (3)\n     Tests  24 passed (24)" } },
  ],
}

const completedWithOnlyToolResponse: ConversationResponse = {
  ...completedResponse,
  steps: [{ id: "report", kind: "tool", tool: { toolCallId: "report", title: "Create report", kind: "edit", status: "completed", rawOutput: "Created report.md" } }],
}

const completedWithPlanResponse: ConversationResponse = {
  ...completedResponse,
  steps: [
    { id: "progress", kind: "message", role: "assistant", content: [{ type: "text", text: "Here is the implementation plan." }] },
    completedResponse.steps[2]!,
  ],
}

const liveWorkingResponse: ConversationResponse = {
  ...completedResponse,
  id: "resp-live",
  live: true,
  endedAt: undefined,
  turn: {
    ...completedResponse.turn!,
    state: "running",
    endedAt: undefined,
  },
  steps: [
    ...completedResponse.steps.slice(0, 2),
    {
      id: "step-tool-live",
      kind: "tool",
      turnId: "turn-1",
      permission: storyPermission,
      tool: storyPermission.request.toolCall,
    },
  ],
}

const consecutiveActivityResponse: ConversationResponse = {
  ...completedResponse,
  id: "resp-activity",
  live: true,
  startedAt: new Date().toISOString(),
  endedAt: undefined,
  turn: { ...completedResponse.turn!, state: "running", endedAt: undefined },
  steps: [
    { id: "intro", kind: "message", role: "assistant", content: [{ type: "text", text: "I'll check the Session view and its existing tests." }] },
    ...completedResponse.steps.slice(0, 2),
    { id: "search", kind: "tool", tool: { toolCallId: "search", title: "Find tool call and thought renderers", kind: "search", status: "completed", rawInput: "rg AgentToolCall packages/components/src" } },
    { id: "thought-2", kind: "message", role: "thought", content: [{ type: "text", text: "Consecutive activity can share one disclosure while messages stay visible." }] },
    { id: "progress", kind: "message", role: "assistant", content: [{ type: "text", text: "The grouping is in place. I'm checking streaming updates and keyboard interaction." }] },
    { id: "test-plan", kind: "message", role: "thought", content: [{ type: "text", text: "Verify that expanding a group survives new tool events." }] },
    { id: "test", kind: "tool", tool: { toolCallId: "test", title: "Run Session component tests", kind: "execute", status: "in_progress", rawInput: "pnpm test" } },
  ],
}

const failedTurnResponse: ConversationResponse = {
  ...completedResponse,
  id: "resp-failed",
  live: false,
  last: true,
  turn: {
    ...completedResponse.turn!,
    state: "failed",
    error: "Rate limit exceeded for model claude-sonnet-4-5",
  },
  steps: completedResponse.steps.slice(0, 2),
}
</script>

<template>
  <Story title="Interactive & Collapsible/Collapsible Panels/AgentResponse">
    <Variant title="Completed With Folded Work">
      <AgentResponse :response="completedResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Remote Computer Result">
      <AgentResponse :response="remoteComputerResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Completed With Tool Result">
      <AgentResponse :response="completedWithToolResultResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Completed With Only Tool">
      <AgentResponse :response="completedWithOnlyToolResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Completed With Plan">
      <AgentResponse :response="completedWithPlanResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Live Working Turn">
      <AgentResponse :response="liveWorkingResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Consecutive Activity">
      <AgentResponse :response="consecutiveActivityResponse" :disabled="false" can-fork />
    </Variant>

    <Variant title="Failed Turn">
      <AgentResponse :response="failedTurnResponse" :disabled="false" can-fork />
    </Variant>
  </Story>
</template>
