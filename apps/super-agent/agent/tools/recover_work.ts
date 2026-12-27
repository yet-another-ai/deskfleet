import { defineTool } from "eve/tools"
import { uuid } from "../lib/coordinator.ts"
import { controlWork } from "../lib/work-control.ts"

export default defineTool({
  description: "At the user's request, retry an uncertain standalone dispatch with its exact stored input and requestId. This can start work if it never reached the Machine. For status alone use work_status.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["requestId"], properties: { requestId: uuid },
  },
  execute(input, ctx) { return controlWork(ctx, "recover", input) },
})
