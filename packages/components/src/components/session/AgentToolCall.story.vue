<script setup lang="ts">
import type { ConversationTool } from "../../services/agent-conversation.ts"
import { storyPermission } from "../../../histoire/fixtures.ts"
import desktopScreenshot from "../../../../../docs/content/public/demo-desktop-light.png?inline"
import AgentToolCall from "./AgentToolCall.vue"

const completedReadTool: ConversationTool = {
  toolCallId: "tc-read-1",
  title: "Read packages/components/src/components/common/UiButton.vue",
  kind: "read",
  status: "completed",
  locations: [{ path: "/workspace/deskfleet/packages/components/src/components/common/UiButton.vue", line: 1 }],
  rawOutput: { linesRead: 42 },
}

const editWithDiffTool: ConversationTool = {
  toolCallId: "tc-edit-1",
  title: "Edit packages/components/src/components/common/UiButton.vue",
  kind: "edit",
  status: "completed",
  locations: [{ path: "/workspace/deskfleet/packages/components/src/components/common/UiButton.vue", line: 10 }],
  content: [
    {
      type: "diff",
      path: "packages/components/src/components/common/UiButton.vue",
      oldText: "  disabled?: boolean\n}",
      newText: "  disabled?: boolean\n  loading?: boolean\n}",
    },
  ],
}

const failedTool: ConversationTool = {
  toolCallId: "tc-fail-1",
  title: "Fetch https://internal.example/api/schema",
  kind: "fetch",
  status: "failed",
  rawInput: { url: "https://internal.example/api/schema" },
  rawOutput: "Error: connect ECONNREFUSED 127.0.0.1:8443",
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

const remoteFailedTool: ConversationTool = {
  toolCallId: "remote-failed",
  title: "deskfleet_remote_mcp_call",
  status: "failed",
  rawInput: {
    machineId: "machine-3",
    serverId: "auv",
    name: "invoke",
    arguments: { command_id: "display.capture", inputs: {} },
  },
  rawOutput: {
    content: [{ type: "text", text: "Screen recording permission is required." }],
    isError: true,
  },
}
</script>

<template>
  <Story title="Interactive & Collapsible/Collapsible Panels/AgentToolCall">
    <Variant title="Completed Read">
      <AgentToolCall :tool="completedReadTool" :live="false" />
    </Variant>

    <Variant title="Edit With Diff Content">
      <AgentToolCall :tool="editWithDiffTool" :live="false" />
    </Variant>

    <Variant title="Awaiting Permission">
      <AgentToolCall :tool="storyPermission.request.toolCall" :permission="storyPermission" live />
    </Variant>

    <Variant title="Failed Tool Call">
      <AgentToolCall :tool="failedTool" :live="false" />
    </Variant>

    <Variant title="Remote Screenshot">
      <AgentToolCall :tool="remoteScreenshotTool" :live="false" />
    </Variant>

    <Variant title="Remote Operation">
      <AgentToolCall :tool="remoteOperationTool" live />
    </Variant>

    <Variant title="Remote Failed">
      <AgentToolCall :tool="remoteFailedTool" :live="false" />
    </Variant>
  </Story>
</template>
