import { defineTool } from "eve/tools"
import { readWork } from "../lib/coordinator.ts"

export default defineTool({
  description: "Refresh this conversation's objectives and workers. Check which items need a human, are blocked or still running before following up.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute(_, ctx) {
    return { work: await readWork(ctx) }
  },
})
