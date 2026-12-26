import { defineInstrumentation } from "eve/instrumentation"

// Keep content, tool arguments, credentials, model replies and worker reports out of logs.
export default defineInstrumentation({
  tracePolicy: () => ({ emit: true, recordInputs: false, recordOutputs: false }),
  events: {
    "call.requested"(event, ctx) {
      ctx.state.set({ tool: event.toolName, startedAt: Date.now() })
    },
    "call.settled"(event, ctx) {
      const state = ctx.state.get() as { tool: string; startedAt: number } | undefined
      if (state) console.info(JSON.stringify({
        event: "deskfleet.coordinator.call", tool: state.tool, outcome: event.outcome,
        durationMs: Date.now() - state.startedAt, sessionId: event.scope.sessionId, turnId: event.scope.turnId,
      }))
    },
    "turn.settled"(event) {
      console.info(JSON.stringify({
        event: "deskfleet.coordinator.turn", outcome: event.outcome, sessionId: event.sessionId, turnId: event.turnId,
      }))
    },
  },
})
