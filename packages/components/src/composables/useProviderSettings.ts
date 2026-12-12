import { watchImmediate } from "@vueuse/core"
import { computed, onBeforeUnmount, ref } from "vue"
import type { ProviderSnapshot } from "@deskfleet/protocol/provider"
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

  async function refresh(): Promise<void> {
    const request = ++revision
    error.value = null
    if (!providerApi || !available.value) { snapshot.value = null; loading.value = false; return }
    loading.value = true
    try {
      const value = await providerApi.list()
      if (request === revision) snapshot.value = value
    } catch (reason) {
      if (request === revision) error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      if (request === revision) loading.value = false
    }
  }

  watchImmediate([() => machine.value?.id, () => account?.teamId.value, available], () => {
    resetEditor?.()
    snapshot.value = null
    void refresh()
  })
  const unsubscribe = providerApi?.onChanged(() => { void refresh() })
  onBeforeUnmount(() => { revision++; unsubscribe?.() })
  return { account, machines, machine, available, snapshot, loading, error, refresh, providerApi }
}
