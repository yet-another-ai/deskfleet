import type { AgentCredentialContext } from "../acp/terminals.ts"
import { ASKPASS_VARIABLES } from "./askpass-chain.ts"
import { windowsAskpassEnvironment, writeAskpassHelper } from "./askpass-launcher.ts"
import type { CredentialBroker, CredentialTerminalContext } from "./credential-broker.ts"

export type CredentialSessionContext = Omit<CredentialTerminalContext, "operation" | "program">

function environmentValue(values: NodeJS.ProcessEnv, name: string): string | undefined {
  if (process.platform !== "win32") return values[name]
  return Object.entries(values).findLast(([key]) => key.toUpperCase() === name)?.[1]
}

/**
 * Adapts a broker to the terminal handler's view of it.
 *
 * `AcpTerminals` knows only "attach this terminal and give me its
 * environment". Registration order, helper installation, and cleanup on a
 * failed attach live here, where they can be tested without a provider.
 */
export function agentCredentialContext(options: {
  broker: CredentialBroker
  historyDirectory: string
  session: CredentialSessionContext
}): AgentCredentialContext {
  return {
    async attach(terminalId, { operation, program, inherited, supplied }): Promise<Record<string, string>> {
      // Register first: the broker takes this terminal's program identity from
      // its registration, never from the helper's own claim.
      options.broker.register(terminalId, { ...options.session, operation, program })
      try {
        const env = await options.broker.environment(terminalId)
        for (const variable of ASKPASS_VARIABLES) {
          const original = environmentValue(inherited, variable)
          const explicit = environmentValue(supplied, variable)
          env[`DESKFLEET_ASKPASS_ORIGINAL_${variable}`] = original ?? ""
          env[`DESKFLEET_ASKPASS_PARAMS_${variable}`] = explicit ?? ""
          env[variable] = !original && explicit !== undefined ? explicit
            : await writeAskpassHelper(options.historyDirectory, variable)
        }
        return process.platform === "win32" ? { ...env, ...windowsAskpassEnvironment() } : env
      } catch (error) {
        options.broker.unregister(terminalId)
        throw error
      }
    },
    detach(terminalId): void {
      options.broker.unregister(terminalId)
    },
  }
}
