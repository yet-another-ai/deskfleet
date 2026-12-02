import type { SuperAgentConclusion } from "@deskfleet/client/super-agent"
import { watchImmediate } from "@vueuse/core"
import { ref, shallowRef } from "vue"
import { useAccountSession } from "./account-session-context.ts"
import { useConnectionResume } from "./useConnectionResume.ts"

/** Accepted outcomes survive a missing assistant reply. A new Session, identity
 * or lifecycle update reads the canonical store with current evidence access. */
export function useSuperAgentConclusions(team: () => string | undefined, session: () => string | undefined,
  machine: () => string | undefined, activity: () => string) {
  const account = useAccountSession()
  const conclusions = shallowRef<SuperAgentConclusion[]>([])
  const error = shallowRef<unknown>()
  const revision = ref(0)
  const refresh = () => { revision.value++ }
  useConnectionResume(refresh)
  let currentScope = ""
  watchImmediate([team, session, machine, () => account?.account.value.serverUrl,
    () => account?.account.value.user?.id, activity, revision],
  async ([teamId, sessionId, machineId, serverUrl, userId], _, onCleanup) => {
    const scope = JSON.stringify([serverUrl, userId, teamId, machineId, sessionId])
    if (scope !== currentScope) {
      currentScope = scope
      conclusions.value = []
      error.value = undefined
    }
    if (!account || !teamId || !sessionId || !userId) return
    let current = true
    onCleanup(() => { current = false })
    try {
      const rows = machineId
        ? await account.central.superAgentConclusions(teamId, sessionId, machineId)
        : await account.central.superAgentConclusions(teamId, sessionId)
      if (current) {
        conclusions.value = [...new Map(rows.map(row => [JSON.stringify([row.objectiveId, row.revision]), row])).values()]
        error.value = undefined
      }
    } catch (reason) {
      if (current) {
        conclusions.value = []
        error.value = reason
      }
    }
  })
  return { conclusions, error, refresh }
}
