import { useAsyncState } from "@vueuse/core"
import { computed, onMounted } from "vue"
import { useI18n } from "vue-i18n"

export function useDesktopSetting<T>(read: () => Promise<T> | undefined) {
  const { t } = useI18n()
  const { state, isLoading, error, executeImmediate } = useAsyncState(
    async (request = read): Promise<T | null> => (await request()) ?? state.value,
    null,
    // Keep the confirmed value on a rejected save. The form reports failures inline.
    { immediate: false, resetOnExecute: false, onError: () => {} },
  )
  const load = () => executeImmediate()
  onMounted(load)

  const requestError = computed(() => error.value instanceof Error ? error.value.message : error.value === undefined ? null : String(error.value))
  const disabled = computed(() => isLoading.value || !state.value)
  const status = computed(() => {
    if (!state.value && !requestError.value) return t("settings.loading")
    if (isLoading.value) return t("catalog.saving")
  })
  const retry = computed(() => !state.value && requestError.value ? load : undefined)
  return { state, disabled, status, retry, requestError, save: executeImmediate }
}
