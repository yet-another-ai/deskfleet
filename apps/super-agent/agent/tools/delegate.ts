import { defineTool } from "eve/tools"
import { delegate, id, operationId, tools } from "../lib/coordinator.ts"

export default defineTool({
  description: "Submit one independent job per message. Continue a known worker with machineId, sessionId, prompt. For new work use machineId, workspaceId, provider and prompt. A receipt only confirms submission. Use an objective for multiple jobs.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["machineId", "prompt"],
    properties: { machineId: id, sessionId: id, workspaceId: id, provider: id, prompt: id,
      context: { type: "string", enum: ["worktree", "directory"] }, baseBranch: id },
  },
  execute(input, ctx) {
    return delegate(tools(ctx), input, operationId(ctx.session, ctx.session.turn.id, "delegate"))
  },
})
