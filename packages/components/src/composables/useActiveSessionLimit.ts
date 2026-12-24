import { computed } from "vue"
import { useAgentSessionsStore } from "../stores/agent-sessions.ts"
import type { AccountSession } from "./useAccountSession.ts"
import { useTeamBilling } from "./useTeamBilling.ts"

/** Matches structured active_session_limit rejections from direct JSON-RPC, Central HTTP RPC, and Electron IPC. */
export function isActiveSessionLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const fields = error as { code?: unknown; diagnostics?: { apiErrorCode?: unknown } }
  return (fields.code ?? fields.diagnostics?.apiErrorCode) === "active_session_limit"
}

/** Checks whether restoring a Session is already blocked by the Team's unarchived Session limit. */
export function useActiveSessionLimit(account: AccountSession | undefined) {
  const partial = account as Partial<AccountSession> | undefined
  const billingAccount = partial?.account && partial.team && typeof partial.central?.billing === "function" ? account : undefined
  const { billing, refresh } = useTeamBilling(billingAccount)
  const agents = useAgentSessionsStore()
  const maxActiveSessions = computed(() => billing.value?.limits.maxActiveSessions ?? null)
  const localUnarchivedCount = computed(() =>
    Object.values(agents.sessions).filter(session => session.archiveState !== "archived").length,
  )

  async function isReached(): Promise<boolean> {
    const max = maxActiveSessions.value
    if (max === null) return false
    if (localUnarchivedCount.value >= max) return true
    if ((billing.value?.usage.activeSessionCount ?? 0) >= max) {
      const latest = await refresh()
      const freshMax = latest?.billing.limits.maxActiveSessions ?? max
      return freshMax !== null && (latest?.billing.usage.activeSessionCount ?? 0) >= freshMax
    }
    return false
  }

  return { isReached }
}
