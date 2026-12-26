import { defineTool } from "eve/tools"
import { advance, tools, uuid } from "../lib/coordinator.ts"

export default defineTool({
  description: "Reconcile an existing objective and deliver ready assignments by their stored request IDs. Safe to retry after an uncertain delivery. Check each receipt.",
  inputSchema: { type: "object", properties: { objectiveId: uuid }, required: ["objectiveId"], additionalProperties: false },
  execute({ objectiveId }, ctx) {
    return advance(tools(ctx), String(objectiveId))
  },
})
