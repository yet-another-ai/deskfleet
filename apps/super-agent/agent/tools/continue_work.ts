import { defineTool } from "eve/tools"
import { id, uuid } from "../lib/coordinator.ts"
import { controlWork } from "../lib/work-control.ts"

export default defineTool({
  description: "Send a new human instruction to the same worker using a standalone requestId from work_status. Use recover_work for a lost receipt. Use objective tools for branches.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["requestId", "prompt"],
    properties: { requestId: uuid, prompt: { ...id, description: "The new instruction with applicable constraints." } },
  },
  execute(input, ctx) { return controlWork(ctx, "continue", input) },
})
