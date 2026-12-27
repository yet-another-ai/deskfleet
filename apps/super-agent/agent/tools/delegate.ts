import { defineTool } from "eve/tools"
import { delegate, id, operationId, tools } from "../lib/coordinator.ts"
import { requireHuman } from "../lib/work-control.ts"

export default defineTool({
  description: "Submit one new independent job per human message with machineId, workspaceId, provider and prompt. Set sessionId only for an unrelated Session explicitly identified by the user. Use continue_work or recover_work for existing assignments. A receipt only confirms submission.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["machineId", "prompt"],
    properties: { machineId: id, sessionId: id, workspaceId: id, provider: id, prompt: id,
      context: { type: "string", enum: ["worktree", "directory"] }, baseBranch: id },
  },
  execute(input, ctx) {
    requireHuman(ctx.session)
    return delegate(tools(ctx), input, operationId(ctx.session, ctx.session.turn.id, "delegate"))
  },
})
