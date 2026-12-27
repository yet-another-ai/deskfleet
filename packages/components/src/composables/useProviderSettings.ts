import { watchImmediate } from "@vueuse/core"
import { computed, onBeforeUnmount, ref } from "vue"
import type { AgentProviderConfig, ProviderSnapshot } from "@deskfleet/protocol/provider"
import { useFleetStore } from "../stores/fleet.ts"
import { useAccountSession } from "./useAccountSession.ts"
import { useOptionalMachineClient } from "./usePlatformClient.ts"

/** Keep editable provider details inside the active settings page, separate from the display cache. */
export function useProviderSettings(resetEditor?: () => void) {
  const account = useAccountSession()
  const providerApi = useOptionalMachineClient()?.providers
  const fleet = providerApi ? useFleetStore() : undefined
  const machines = computed(() => account?.machines.value ?? fleet?.machines ?? [])
  const machine = computed(() => machines.value.find(value => value.id === fleet?.targetId))
  const available = computed(() => !!machine.value?.online)
  const snapshot = ref<ProviderSnapshot | null>(null)
  const loading = ref(false)
  const error = ref<string | null>(null)
  let revision = 0
  let running: Promise<void> | undefined
  let dirty = false

  function refresh(): Promise<void> {
    if (running) { dirty = true; return running }
    error.value = null
    if (!providerApi || !available.value) { snapshot.value = null; loading.value = false; return Promise.resolve() }
    const request = revision
    loading.value = true
    running = (async () => {
      do {
        dirty = false
        try {
          const value = await providerApi.list()
          if (request === revision && !dirty) snapshot.value = value
        } catch (reason) {
          if (request === revision && !dirty) error.value = reason instanceof Error ? reason.message : String(reason)
        }
      } while (request === revision && dirty)
      if (request === revision) { loading.value = false; running = undefined }
    })()
    return running
  }

  function confirmed(value: AgentProviderConfig | string): void {
    if (!snapshot.value) return
    const providers = snapshot.value.providers
    const index = providers.findIndex(item => item.id === (typeof value === "string" ? value : value.id))
    if (typeof value === "string") {
      if (index !== -1) providers.splice(index, 1)
    } else if (index === -1) providers.push(value)
    else providers[index] = value
    // Reads issued before this acknowledgement cannot undo it.
    void refresh()
  }

  watchImmediate([() => machine.value?.id, () => account?.teamId.value, available], () => {
    revision++
    running = undefined
    resetEditor?.()
    snapshot.value = null
    void refresh()
  })
  const unsubscribe = providerApi?.onChanged(() => { void refresh() })
  onBeforeUnmount(() => { revision++; unsubscribe?.() })
  return { account, machines, machine, available, snapshot, loading, error, refresh, confirmed, providerApi }
}
