import type { AvailableCommand, SessionConfigOption, SessionNotification } from "@agentclientprotocol/sdk/unstable"
import { agentConfiguration, agentConfigurationSelection, type AgentConfigOption, type AgentConfigurationSelection } from "@deskfleet/protocol/agent-configuration"
import type { AgentCommand, AgentRun } from "@deskfleet/protocol/agent"
import type { AgentJournal } from "./store.ts"
import { isSubagentNotification } from "@deskfleet/protocol/agent-session-scope"

const READ_ONLY_MODE_IDS = new Set(["read-only", "read_only", "readonly"])
const MANUAL_APPROVAL_MODE_IDS = new Set(["default", "manual"])
const AUTO_OR_WRITE_MODE_IDS = new Set([
  "agent",
  "agent-full-access",
  "agent_full_access",
  "workspace-write",
  "workspace_write",
  "full-access",
  "full_access",
  "acceptedits",
  "accept-edits",
  "accept_edits",
  "bypasspermissions",
  "bypass-permissions",
  "bypass_permissions",
  "bypass",
  "auto",
  "dontask",
  "dont-ask",
  "dont_ask",
  "yolo",
])

/**
 * Pick the safest advertised execution mode for a read-only investigation strictly from the
 * provider's live mode catalog (never inferred from provider names):
 * 1. Prefer an explicit read-only mode (e.g. Codex `read-only`) so the provider runs in a read-only execution mode.
 * 2. Otherwise, if the provider's current default is a permissive/auto-write mode and it offers `default` or `manual`, clamp to that.
 */
export function selectReadOnlyMode(modes: AgentConfigOption | null | undefined): string | undefined {
  if (!modes?.options.length) return undefined
  const readOnly = modes.options.find(choice => READ_ONLY_MODE_IDS.has(choice.id.trim().toLowerCase()))
  if (readOnly) return readOnly.id
  if (AUTO_OR_WRITE_MODE_IDS.has(modes.currentValue.trim().toLowerCase())) {
    const manual = modes.options.find(choice => MANUAL_APPROVAL_MODE_IDS.has(choice.id.trim().toLowerCase()))
    if (manual) return manual.id
  }
  return undefined
}

/** Use the last confirmed provider choices, including after a daemon restart. */
export async function savedAgentConfiguration(journal: AgentJournal, sessionId: string): Promise<{
  options: SessionConfigOption[]; selection: AgentConfigurationSelection; commands?: AvailableCommand[]; readOnly?: boolean
}> {
  const snapshot = await journal.read(sessionId)
  // Configuration before a provider switch describes an Agent that no longer owns this Session.
  const since = snapshot.session.configurationSinceSeq === undefined ? 0n : BigInt(snapshot.session.configurationSinceSeq)
  const generation = Math.max(0, ...snapshot.runs.map(run => run.generation))
  let end = BigInt(snapshot.session.lastEventSeq)
  let configuration: { options: SessionConfigOption[]; selection: AgentConfigurationSelection; readOnly?: boolean } | undefined
  let commands: AvailableCommand[] | undefined
  let commandsResolved = false
  while (end > 0n) {
    const start = end > 200n ? end - 200n : 0n
    const events = await journal.history(sessionId, String(start), 200)
    for (const event of events.reverse()) {
      if (BigInt(event.seq) > end) continue
      if (BigInt(event.seq) < since) return { ...(configuration ?? { options: [], selection: {} }), ...(commands ? { commands } : {}) }
      if (event.kind === "acp") {
        const notification = event.payload as SessionNotification
        if (isSubagentNotification(notification)) continue
        const update = notification.update
        if (update.sessionUpdate === "available_commands_update" && !commandsResolved && event.runGeneration === generation) {
          commands = update.availableCommands
          commandsResolved = true
        }
        if (update.sessionUpdate === "config_option_update" && !configuration) {
          const selected = agentConfiguration(update.configOptions)
          configuration = { options: update.configOptions, selection: agentConfigurationSelection(selected) }
        }
      }
      // A fresh provider process must advertise its own command catalog. Old
      // commands can disappear after configuration or skill changes.
      if (event.kind === "run" && (event.payload as AgentRun).generation === generation
        && (event.payload as AgentRun).state === "starting") commandsResolved = true
      if (event.kind === "command") {
        const command = event.payload as AgentCommand
        // Creation completes after the first provider catalog is recorded. Only
        // its original accepted command is a fallback when no catalog exists.
        if (!configuration && command.method === "_deskfleet/session/create" && command.isCanonical && command.status === "accepted") configuration = {
          options: [],
          ...(command.params.readOnly === true ? { readOnly: true } : {}),
          selection: {
            model: command.params.model as string | undefined,
            reasoningEffort: command.params.reasoningEffort as string | undefined,
            mode: command.params.readOnly === true ? undefined : command.params.mode as string | undefined,
            ...(command.params.configValues ? { configValues: command.params.configValues as AgentConfigurationSelection["configValues"] } : {}),
          },
        }
      }
      if (configuration && commandsResolved) return { ...configuration, ...(commands ? { commands } : {}) }
    }
    end = start
  }
  return { ...(configuration ?? { options: [], selection: {} }), ...(commands ? { commands } : {}) }
}
