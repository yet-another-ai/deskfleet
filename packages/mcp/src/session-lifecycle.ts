import catalog from "./remote-tools.json" with { type: "json" }

const group = catalog.find(entry => entry.sessionLifecycle !== undefined)!
type Action = keyof typeof group.sessionLifecycle
const remoteSchema = { ...group.remoteInputSchema, type: "object" as const }
const { machineId: _targetMachine, ...properties } = remoteSchema.properties

/** The authenticated relay consumes machineId before the target receives the command. */
export const localSessionLifecycleSchema = {
  ...remoteSchema,
  properties,
  required: remoteSchema.required.filter(field => field !== "machineId"),
}

export const sessionLifecycleTools = (Object.keys(group.sessionLifecycle) as Action[]).sort().map(action => {
  const { operation, localDescription, remoteDescription } = group.sessionLifecycle[action]
  const method = `_deskfleet/session/${action}` as const
  return {
    action, operation, method,
    local: { name: `deskfleet_session_${action}`, description: localDescription, method, inputSchema: localSessionLifecycleSchema },
    remote: { name: `deskfleet_remote_session_${action}`, description: remoteDescription, method: `remoteMcp/${operation}`, inputSchema: remoteSchema },
  }
})

export type SessionLifecycleTool = typeof sessionLifecycleTools[number]
