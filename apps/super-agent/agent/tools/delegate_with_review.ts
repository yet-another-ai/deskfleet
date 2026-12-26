import { defineTool } from "eve/tools"
import { delegateWithReview, id, operationId, tools } from "../lib/coordinator.ts"

export default defineTool({
  description: "Start one implementation with required independent review on the same Git Workspace. Uses separate worktrees. Creates the goal and submits ready work. Continue it with advance_objective.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["machineId", "workspaceId", "provider", "prompt", "criteria", "sharedConstraints"],
    properties: {
      machineId: id, workspaceId: id, provider: id, reviewProvider: id, baseBranch: id,
      prompt: { ...id, description: "Implementation scope and the artifact to supply for review." },
      criteria: { ...id, description: "Acceptance criteria to verify independently." },
      sharedConstraints: { type: "array", items: id, maxItems: 32, description: "Verbatim constraints from this human message. Use [] if none." },
    },
  },
  execute(input, ctx) {
    if (!ctx.session.auth.current?.attributes.userRequestHash || ctx.session.auth.steeredBy?.length) {
      throw new Error("Use a separate human request to create the review objective")
    }
    return delegateWithReview(tools(ctx), operationId(ctx.session, ctx.session.turn.id, "review"), input)
  },
})
