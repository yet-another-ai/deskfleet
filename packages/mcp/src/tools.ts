import remoteTools from "./remote-tools.json" with { type: "json" }
import { sessionLifecycleTools } from "./session-lifecycle.ts"
import { ToolSchema, type Tool } from "@modelcontextprotocol/sdk/types.js"

const id = { type: "string", minLength: 1 }
const requestId = { type: "string", format: "uuid", description: "Choose a fresh UUID for a new assignment or input. Reuse that UUID and the same arguments when retrying an uncertain delivery." }
const supersedesRequestId = { type: "string", format: "uuid", description: "For an intentional reassignment, identify the previous request whose results should no longer advance the objective." }
const object = (properties: Record<string, object>, required: string[] = []) => ({
  type: "object" as const, properties, required, additionalProperties: false,
})
const configValues = {
  type: "object",
  additionalProperties: {
    oneOf: [
      { type: "string", minLength: 1 },
      { type: "boolean" },
    ],
  },
  description: "Additional provider-specific configuration options keyed by configOption id.",
}
const configuration = object({ model: id, reasoningEffort: id, mode: id, configValues })
const trigger = { oneOf: [
  object({ kind: { const: "manual" } }, ["kind"]),
  object({ kind: { const: "daily" }, time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }, timeZone: id }, ["kind", "time", "timeZone"]),
  object({ kind: { const: "weekly" }, time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }, timeZone: id,
    weekdays: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 }, minItems: 1, uniqueItems: true, description: "Sunday is 0, Saturday is 6." },
  }, ["kind", "time", "timeZone", "weekdays"]),
  object({ kind: { const: "interval" }, minutes: { type: "integer", minimum: 1 } }, ["kind", "minutes"]),
] }
const target = { oneOf: [
  object({ kind: { const: "new" }, provider: id, context: { enum: ["worktree", "directory"] }, configuration }, ["kind", "provider", "context"]),
  object({ kind: { const: "existing" }, sessionId: id }, ["kind", "sessionId"]),
] }
const fields = { title: id, prompt: id, enabled: { type: "boolean" }, yolo: { type: "boolean", description: "When true, dispatched Sessions auto-approve permission requests. Omit or false keeps manual approval." }, target, trigger }
const sessionFields = {
  provider: id,
  context: { enum: ["worktree", "directory"] },
  title: id,
  prompt: id,
  baseBranch: id,
  allowConcurrentDirectory: {
    type: "boolean",
    description: "Override the concurrent directory conflict guard when another active directory Session is already running in the same Workspace. Prefer context='worktree' for Git Workspaces.",
  },
  resourceLocks: {
    type: "array",
    maxItems: 8,
    items: id,
    description: "Optional exclusive machine resource labels held while this Session is busy (e.g. 'desktop', 'port:3000', 'heavy-build', 'gpu').",
  },
  forceResourceLock: {
    type: "boolean",
    description: "Override a resource lock conflict on this machine.",
  },
  yolo: {
    type: "boolean",
    description: "Auto-approve permission requests in the created Session. Defaults to true when the parent Session is YOLO (pass false to opt down); rejected when the parent Session is not YOLO.",
  },
  configuration,
}
const directories = {
  type: "array",
  items: object({ path: id }, ["path"]),
  minItems: 1,
  description: "Ordered absolute directory paths; the first directory is the Workspace default.",
}

const transferFields = {
  sourcePath: { ...id, description: "Absolute path of the source file or directory." },
  destinationDirectory: { ...id, description: "Existing absolute directory on the receiving machine." },
  conflict: { enum: ["ask", "replace", "rename", "skip"], description: "Defaults to ask, which reports a conflict without overwriting anything." },
}

/** The tool surface is independent of an ACP provider and of daemon implementation details. */
export const DESKFLEET_TOOLS: (Tool & { method: string })[] = [
  ...remoteTools.flatMap<Tool & { method: string }>(entry => {
    if (entry.sessionLifecycle) return sessionLifecycleTools.map(tool => tool.remote)
    const { operation, ...definition } = entry
    return [{ ...ToolSchema.parse(definition), method: `remoteMcp/${operation}` }]
  }),
  { name: "deskfleet_remote_files", method: "remoteMcp/files", description: "List a directory or stat a file or directory on another machine. Omit path when listing to inspect the remote machine's home directory and filesystem roots. Requires read or operate permission.", inputSchema: object({ machineId: id, operation: { enum: ["list", "stat"] }, path: id }, ["machineId"]) },
  {
    name: "deskfleet_remote_file_upload", method: "remoteMcp/fileUpload",
    description: "Upload a local file or directory to another machine. Requires the target's operate permission. Give the receiving Agent the returned destinationPath on success.",
    inputSchema: object({ machineId: id, ...transferFields }, ["machineId", "sourcePath", "destinationDirectory"]),
  },
  {
    name: "deskfleet_remote_file_download", method: "remoteMcp/fileDownload",
    description: "Download a file or directory from another machine into a local directory. Requires the target's read or operate permission. Returns destinationPath on success.",
    inputSchema: object({ machineId: id, ...transferFields }, ["machineId", "sourcePath", "destinationDirectory"]),
  },
  {
    name: "deskfleet_remote_file_copy", method: "remoteMcp/fileCopy",
    description: "Copy a file or directory between two other machines in this Team via the calling daemon. Requires read or operate on the source and operate on the destination. Give the receiving Agent the returned destinationPath on success.",
    inputSchema: object({ sourceMachineId: id, destinationMachineId: id, ...transferFields },
      ["sourceMachineId", "destinationMachineId", "sourcePath", "destinationDirectory"]),
  },
  {
    name: "deskfleet_remote_port_forward", method: "remoteMcp/portForward",
    description: "Forward a TCP service on another machine's loopback interface to 127.0.0.1 on this Agent's machine. Requires allowPortForwarding and a live user login. Returns id and localPort. Stop when done. Expires with the MCP lease or after at most one hour.",
    inputSchema: object({
      machineId: id, targetPort: { type: "integer", minimum: 1, maximum: 65535 },
      targetHost: { enum: ["127.0.0.1", "::1", "localhost"], default: "127.0.0.1" },
      localPort: { type: "integer", minimum: 0, maximum: 65535, default: 0, description: "Omit or pass zero for an available local port." },
    }, ["machineId", "targetPort"]),
  },
  {
    name: "deskfleet_remote_port_forwards", method: "remoteMcp/portForwards",
    description: "List this Agent's active TCP forwards with IDs, local addresses and remote targets.",
    inputSchema: object({}),
  },
  {
    name: "deskfleet_remote_port_forward_stop", method: "remoteMcp/portForwardStop",
    description: "Close this Agent's TCP forward and its connections by id. The target service keeps running.",
    inputSchema: object({ id: { type: "string", format: "uuid" } }, ["id"]),
  },
  { name: "deskfleet_context", method: "catalogList", description: "Read this Agent's authorized machine and Workspace context, including available directories and (for machine-scoped or Super Agent Sessions) live system status, active terminals, and workload summary.", inputSchema: object({}) },
  { name: "deskfleet_workspace_create", method: "workspaceCreate", description: "Create a Workspace on this machine from one or more existing absolute directory paths; the first path is the default directory. Available to machine-scoped Sessions.", inputSchema: object({ name: id, directories }, ["name", "directories"]) },
  { name: "deskfleet_workspace_update", method: "workspaceUpdate", description: "Update a Workspace's name and ordered directories on this machine. Available to machine-scoped and Super Agent Sessions.", inputSchema: object({ workspaceId: id, name: id, directories }, ["workspaceId", "name", "directories"]) },
  { name: "deskfleet_workspace_delete", method: "workspaceDelete", description: "Delete a Workspace catalog record on this machine (never deletes source directories on disk). Available to machine-scoped and Super Agent Sessions.", inputSchema: object({ workspaceId: id }, ["workspaceId"]) },
  { name: "deskfleet_providers", method: "providerList", description: "List available Agent provider identities for creating Sessions and scheduled tasks on this machine. Use deskfleet_provider_configuration to inspect a provider's available models, reasoning efforts, modes, and configuration options.", inputSchema: object({}) },
  { name: "deskfleet_provider_probe", method: "providerProbe", description: "Probe a configured Agent provider's installation and credential readiness on this machine before dispatching work.", inputSchema: object({ provider: id }, ["provider"]) },
  { name: "deskfleet_agent_usage", method: "_deskfleet/agent/usage", description: "Read current usage/quota status for a configured Agent provider on this machine.", inputSchema: object({ provider: id }, ["provider"]) },
  { name: "deskfleet_provider_configuration", method: "_deskfleet/agent/configuration", description: "Inspect an Agent provider's available models, reasoning efforts, modes, and configuration options on this machine before creating or messaging a Session. Optionally pass workspaceId or partial configuration (such as model) to inspect model-dependent options.", inputSchema: object({ provider: id, workspaceId: id, configuration }, ["provider"]) },
  { name: "deskfleet_sessions", method: "_deskfleet/session/list", description: "List Sessions in this Agent's delegation scope (its Workspace, or itself and all Workspace Sessions when machine-scoped or cross-workspace delegation is enabled), including live runtime state (runState, busy, activeTurnId, pending inputs/permissions/elicitations).", inputSchema: object({}) },
  { name: "deskfleet_session", method: "_deskfleet/session/subscribe", description: "Inspect a Session in this Agent's delegation scope, including its latest execution state.", inputSchema: object({ sessionId: id }, ["sessionId"]) },
  { name: "deskfleet_session_history", method: "_deskfleet/session/history", description: "Read a page of recorded events for a Session in this Agent's delegation scope. Continue with the last event's seq as afterSeq.", inputSchema: object({ sessionId: id, afterSeq: { type: "string", pattern: "^[0-9]+$" }, limit: { type: "integer", minimum: 1, maximum: 200 } }, ["sessionId", "afterSeq"]) },
  { name: "deskfleet_session_create", method: "_deskfleet/session/create", description: "Create a Session on this machine for task orchestration (not lightweight in-task subagent work) and optionally submit its first prompt. Select an Agent provider from deskfleet_providers and optional model/reasoningEffort/mode/configValues from deskfleet_provider_configuration. Prefer context='worktree' (with optional baseBranch) for Git Workspaces to avoid conflicts with concurrent tasks. Workspace Sessions default to their own Workspace (and can target sibling Workspaces when cross-workspace delegation is enabled); machine-scoped Sessions can target a Workspace or omit workspaceId to use the home directory.", inputSchema: object({ requestId, supersedesRequestId, workspaceId: id, ...sessionFields }, ["requestId", "provider"]) },
  { name: "deskfleet_session_send", method: "_deskfleet/input/submit", description: "Submit a prompt to a Session in this Agent's delegation scope. Optionally switch the Agent provider or update configuration (model, reasoningEffort, mode, configValues) before submitting; changing provider or configuration requires backlog delivery and an idle Session. Backlog messages resume a stopped or interrupted Session; steer messages require an active turn.", inputSchema: object({ requestId, supersedesRequestId, sessionId: id, prompt: id, delivery: { enum: ["backlog", "steer"] }, turnId: id, provider: id, configuration, allowConcurrentDirectory: sessionFields.allowConcurrentDirectory, resourceLocks: sessionFields.resourceLocks, forceResourceLock: sessionFields.forceResourceLock }, ["requestId", "sessionId", "prompt"]) },
  { name: "deskfleet_session_answer", method: "mcp/sessionAnswer", description: "As the assigning Super Agent, answer a pending form on this machine using the user's instructions or verified facts. Supply values keyed by the original form's field names. Ask the user about unresolved choices. Permissions, consent and credentials require the original human interaction.", inputSchema: object({
    sessionId: id, assignmentRequestId: { type: "string", format: "uuid" }, elicitationId: id,
    content: { type: "object", additionalProperties: { anyOf: [
      { type: "string" }, { type: "number" }, { type: "boolean" }, { type: "array", items: { type: "string" } },
    ] } },
  }, ["sessionId", "assignmentRequestId", "elicitationId", "content"]) },
  { name: "deskfleet_session_cancel", method: "_deskfleet/turn/cancel", description: "Cancel an active turn in a Session in this Agent's delegation scope. Omit turnId to cancel the Session's currently active turn.", inputSchema: object({ requestId, sessionId: id, turnId: id }, ["requestId", "sessionId"]) },
  ...sessionLifecycleTools.map(tool => tool.local),
  { name: "deskfleet_session_fork", method: "_deskfleet/session/fork", description: "Fork an idle Session in this Agent's delegation scope into a new Session inheriting its conversation history in a fresh worktree (default) or directory context.", inputSchema: object({ requestId, sessionId: id, context: { enum: ["worktree", "directory"] }, title: id }, ["requestId", "sessionId"]) },
  { name: "deskfleet_git_branches", method: "_deskfleet/git/branches", description: "List Git branches and default branch metadata for a Workspace on this machine before choosing a baseBranch for a worktree Session.", inputSchema: object({ workspaceId: id }) },
  { name: "deskfleet_git_status", method: "_deskfleet/git/status", description: "Inspect Git repository branch, staged/unstaged/untracked changes, or branch diff summary for a Session in this Agent's delegation scope.", inputSchema: object({ sessionId: id, mode: { enum: ["uncommitted", "base"] }, force: { type: "boolean" } }, ["sessionId"]) },
  { name: "deskfleet_git_diff", method: "_deskfleet/git/diff", description: "Read a file diff from a Session's Git repository on this machine using a repositoryId and path returned by deskfleet_git_status.", inputSchema: object({ sessionId: id, repositoryId: id, path: id, kind: { enum: ["branch", "staged", "unstaged", "untracked"] }, mode: { enum: ["uncommitted", "base"] } }, ["sessionId", "repositoryId", "path", "kind"]) },
  { name: "deskfleet_schedules", method: "scheduleList", description: "List scheduled tasks and recent runs in this Agent's Workspace.", inputSchema: object({}) },
  { name: "deskfleet_schedule_create", method: "scheduleCreate", description: "Create a scheduled task in this Agent's Workspace. Use an explicit IANA time zone for daily or weekly times. New runs create a Session; existing targets append a prompt to that Session. Optional yolo auto-approves permission requests on dispatched Sessions.", inputSchema: object({ schedule: object(fields, ["title", "prompt", "enabled", "target", "trigger"]) }, ["schedule"]) },
  { name: "deskfleet_schedule_update", method: "scheduleUpdate", description: "Update a Workspace scheduled task. Set enabled to false to pause it. Optional yolo controls permission auto-approval for future dispatches.", inputSchema: object({ scheduleId: id, changes: object(fields) }, ["scheduleId", "changes"]) },
  { name: "deskfleet_schedule_delete", method: "scheduleDelete", description: "Delete a Workspace scheduled task. Existing Sessions and their history remain available.", inputSchema: object({ scheduleId: id }, ["scheduleId"]) },
  { name: "deskfleet_schedule_run", method: "scheduleRun", description: "Run a Workspace scheduled task now, including a manual task.", inputSchema: object({ scheduleId: id }, ["scheduleId"]) },
]

/** Restricted reporting entry exposed only to Workers bound to a Super Agent request; never exposed to classic sessions. */
export const DESKFLEET_SA_WORKER_TOOLS: (Tool & { method: string })[] = [
  {
    name: "deskfleet_sa_report",
    method: "_deskfleet/super-agent/workerReport",
    description: "Report structured feedback to the bound Super Agent conversation. Use kind='milestone' only for an immediately usable finding, scope-changing fact, or requested checkpoint while work continues; use kind='activity' for brief routine progress details; use kind='final_answer' to explicitly mark a final deliverable; use kind='ack' only when confirming a new delegated task if not already confirmed. Supply a stable submissionId when retrying to avoid duplicates. The host binds target identity automatically.",
    inputSchema: object({
      kind: { enum: ["ack", "activity", "milestone", "final_answer"] },
      text: id,
      submissionId: id,
    }, ["kind", "text"]),
  },
]
