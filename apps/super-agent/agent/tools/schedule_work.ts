import { defineTool } from "eve/tools"
import { id, object, operationId, tools } from "../lib/coordinator.ts"

export default defineTool({
  description: "Create one recurring job at local HH:mm in an IANA time zone. Omit weekdays for daily. Use Sunday=0 through Saturday=6. Requires a current human request. Runs start in new worktrees.",
  inputSchema: {
    type: "object", additionalProperties: false,
    required: ["machineId", "workspaceId", "provider", "prompt", "title", "time", "timeZone"],
    properties: {
      machineId: id, workspaceId: id, provider: id, prompt: id, title: id, timeZone: id,
      baseBranch: { ...id, description: "The requested Git branch, resolved on the Machine at each run. Omit to use the checkout's current HEAD." },
      notifyOn: { type: "string", enum: ["every_run", "exceptions_only"],
        description: "Defaults to every_run. Use exceptions_only for alerts on failures, blockers, skipped or unverified runs." },
      time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
      weekdays: { type: "array", minItems: 1, maxItems: 7, uniqueItems: true, items: { type: "integer", minimum: 0, maximum: 6 } },
    },
  },
  async execute({ machineId, workspaceId, provider, baseBranch, prompt, title, time, timeZone, weekdays, notifyOn }, ctx) {
    if (!ctx.session.auth.current?.attributes.userRequestHash || ctx.session.auth.steeredBy?.length) {
      throw new Error("Ask the user to confirm the recurring job in a separate message")
    }
    const trigger = weekdays ? { kind: "weekly", time, timeZone, weekdays } : { kind: "daily", time, timeZone }
    const target = { kind: "new", provider, context: "worktree", ...(baseBranch !== undefined && { baseBranch }) }
    const schedule = { title, prompt, enabled: true, target, trigger, notifyOn }
    const result = object(await tools(ctx)("deskfleet_remote_schedule_create", {
      operationId: operationId(ctx.session, ctx.session.turn.id, "schedule"), machineId, workspaceId, schedule,
    }))
    if (typeof result.id !== "string" || !result.id || typeof result.enabled !== "boolean") {
      throw new Error("Incomplete schedule receipt. Check existing schedules before retrying.")
    }
    return { machineId, workspaceId, scheduleId: result.id, enabled: result.enabled, trigger: result.trigger,
      target: result.target, nextRunAt: result.nextRunAt, reportsToChat: result.reportsToChat === true, notifyOn: result.notifyOn }
  },
})
