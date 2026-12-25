import { defineTool } from "eve/tools"
import { id, tools } from "../lib/coordinator.ts"
import { resolveTarget } from "../lib/targets.ts"

export default defineTool({
  description: "Find matching Team Workspaces, ranked live machines, resource conflicts, provider readiness and quotas. Filter by names or IDs. Follow nextOffset if needed.",
  inputSchema: { type: "object", properties: { workspace: id, machine: id, provider: id, offset: { type: "integer", minimum: 0 } }, additionalProperties: false },
  execute(input, ctx) {
    const abortSignal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(20_000)])
    return resolveTarget(tools({ session: ctx.session, abortSignal }), input)
  },
})
