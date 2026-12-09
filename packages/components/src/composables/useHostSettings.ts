import { computed, ref } from "vue"
import { useAsyncState } from "@vueuse/core"
import type { HostSettingKey, HostSettingsPatch, HostSettingsSnapshot } from "@deskfleet/client/settings"
import { usePlatformClient } from "./usePlatformClient.ts"

export function useHostSettings(options: { immediate?: boolean } = {}) {
  const client = usePlatformClient()
  const immediate = options.immediate ?? client.platform !== "web"
  const choosingKey = ref<HostSettingKey | null>(null)
  const chooseError = ref<string | null>(null)

  const { state: snapshot, isLoading, error: asyncError, executeImmediate } = useAsyncState(
    async (patch?: HostSettingsPatch): Promise<HostSettingsSnapshot | null> => patch
      ? client.settings.patchHostSettings(patch)
      : client.settings.getHostSettings(),
    null,
    { resetOnExecute: false, immediate },
  )

  const busy = computed(() => isLoading.value || choosingKey.value !== null)
  const error = computed(() => {
    if (chooseError.value) return chooseError.value
    const reason = asyncError.value
    return reason instanceof Error ? reason.message : reason ? String(reason) : null
  })

  function reload() {
    chooseError.value = null
    return executeImmediate()
  }

  function patch(changes: HostSettingsPatch) {
    chooseError.value = null
    return executeImmediate(changes)
  }

  async function chooseDirectory(key: HostSettingKey): Promise<void> {
    if (busy.value) return
    choosingKey.value = key
    chooseError.value = null
    try {
      const selected = await client.settings.chooseHostSettingDirectory(key)
      if (selected !== null) {
        choosingKey.value = null
        await executeImmediate({ [key]: selected } as HostSettingsPatch)
      }
    } catch (reason) {
      chooseError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      choosingKey.value = null
    }
  }

  return { snapshot, isLoading, choosingKey, busy, error, reload, patch, chooseDirectory }
}

export type HostSettingsState = ReturnType<typeof useHostSettings>
