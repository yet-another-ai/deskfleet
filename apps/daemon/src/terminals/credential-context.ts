import type { AgentCredentialContext } from "../acp/terminals.ts"
import { writeAskpassHelper } from "./askpass-launcher.ts"
import type { CredentialBroker, CredentialTerminalContext } from "./credential-broker.ts"

export type CredentialSessionContext = Omit<CredentialTerminalContext, "operation" | "program">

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
    async attach(terminalId, { operation, program }): Promise<Record<string, string>> {
      const helper = await writeAskpassHelper(options.historyDirectory)
      // Register first: the broker takes this terminal's program identity from
      // its registration, never from the helper's own claim.
      options.broker.register(terminalId, { ...options.session, operation, program })
      try {
        return await options.broker.environment(terminalId, helper)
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
