import { defineTool } from "eve/tools"
import { id, tools } from "../lib/coordinator.ts"
import { resolveTarget } from "../lib/targets.ts"

export default defineTool({
  description: "Find a Workspace and provider. Follow nextOffset with the same filters and compare all pages. Prefer exact IDs and names. Narrow partial, ambiguous or not_checked results by ID before dispatch, or ask the user. Check readiness. Unknown quota is not zero. Never silently replace a requested target.",
  inputSchema: { type: "object", properties: { workspace: id, machine: id, provider: id, offset: { type: "integer", minimum: 0 } }, additionalProperties: false },
  execute(input, ctx) {
    const abortSignal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(20_000)])
    return resolveTarget(tools({ session: ctx.session, abortSignal }), input)
  },
})
