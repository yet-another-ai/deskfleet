import { defineTool } from "eve/tools"
import { readWork } from "../lib/coordinator.ts"

export default defineTool({
  description: "Refresh this conversation's work before following up. Find a standalone worker's requestId or an objective's objectiveId, revision and worker keys. Check for pending human input, blockers and active work.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute(_, ctx) {
    return { work: await readWork(ctx) }
  },
})
