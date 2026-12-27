import { defineTool } from "eve/tools"
import { id, uuid } from "../lib/coordinator.ts"
import { controlWork } from "../lib/work-control.ts"

export default defineTool({
  description: "Stop only the work the user selected in work_status. Supply either a standalone requestId or objectiveId and revision. Include assignmentKey to stop one branch and its dependants. Stopping is unconfirmed.",
  inputSchema: {
    type: "object", additionalProperties: false,
    properties: {
      requestId: uuid, objectiveId: uuid, revision: { type: "integer", minimum: 1 },
      assignmentKey: { ...id, description: "Exact worker key. Omit only to stop the entire objective." },
    },
  },
  execute(input, ctx) { return controlWork(ctx, "stop", input) },
})
