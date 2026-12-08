<script lang="ts">
import type { WindowsDesktopServiceApi } from "@deskfleet/client/windows-desktop-service"
import { ref, type Ref } from "vue"

// Dismissal lasts for the current desktop session (scoped per API instance) so
// switching views keeps it hidden without leaving hosts outdated across restarts.
const dismissedByApi = new WeakMap<WindowsDesktopServiceApi, Ref<boolean>>()

function sessionDismissed(api: WindowsDesktopServiceApi | undefined): Ref<boolean> {
  if (!api) return ref(false)
  let dismissed = dismissedByApi.get(api)
  if (!dismissed) {
    dismissed = ref(false)
    dismissedByApi.set(api, dismissed)
  }
  return dismissed
}
</script>

<script setup lang="ts">
import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import { Download, ShieldAlert, X } from "@lucide/vue"
import { useAsyncState, useEventListener } from "@vueuse/core"
import { computed, onScopeDispose, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import UiButton from "../common/UiButton.vue"

const api = usePlatformClient().windowsDesktopService
const { t } = useI18n()
const dismissed = sessionDismissed(api)
const state = shallowRef<WindowsDesktopServiceState | null>(null)
let stateVersion = 0
let disposed = false

const { isLoading, error, executeImmediate } = useAsyncState(
  async () => {
    const next = await (api!.update ? api!.update() : api!.setEnabled(true))
    stateVersion++
    state.value = next
    return next
  },
  undefined,
  // Cancelled UAC and setup failures are surfaced by the inline alert.
  { immediate: false, onError: () => {} },
)

function refreshStatus(): void {
  if (!api) return
  const snapshotVersion = ++stateVersion
  // A newer live event or later refresh must win over a slower snapshot crossing IPC.
  void api.get().then(value => {
    if (!disposed && stateVersion === snapshotVersion && !isLoading.value) state.value = value
  }).catch(() => {})
}

if (api) {
  const unsubscribe = api.onChanged?.(value => {
    stateVersion++
    state.value = value
    if (!value.installed || !value.updateAvailable) error.value = undefined
  })
  refreshStatus()
  onScopeDispose(() => { disposed = true; unsubscribe?.() })
}

const visible = computed(() => Boolean(
  api
  && !dismissed.value
  && state.value?.available
  && state.value.installed
  && state.value.updateAvailable
  && !state.value.silentUpdateAvailable,
))

useEventListener("focus", () => {
  if (!api || !visible.value || isLoading.value) return
  refreshStatus()
})

const requestError = computed(() => error.value instanceof Error ? error.value.message : error.value ? String(error.value) : null)
const label = computed(() => {
  if (isLoading.value) return t("windowsServiceUpdates.updating")
  if (requestError.value) return t("windowsServiceUpdates.retry")
  return t("windowsServiceUpdates.update")
})

function update(): void {
  if (!isLoading.value) void executeImmediate()
}

function dismiss(): void {
  dismissed.value = true
}
</script>

<template>
  <div v-if="visible" data-windows-service-update class="app-no-drag shrink-0 px-2 pb-2">
    <div class="rounded-lg border border-ui-accent/25 bg-ui-accent/8 p-2">
      <div class="mb-2 flex items-center gap-1.5 text-xs text-ui-text-muted">
        <ShieldAlert :size="14" class="shrink-0" aria-hidden="true" />
        <p class="m-0 min-w-0 flex-1">{{ t("windowsServiceUpdates.available") }}</p>
        <UiButton
          variant="ghost"
          size="icon"
          :label="t('windowsServiceUpdates.dismiss')"
          data-windows-service-update-dismiss
          @click="dismiss"
        >
          <X :size="14" aria-hidden="true" />
        </UiButton>
      </div>
      <UiButton
        variant="primary"
        class="w-full"
        :loading="isLoading"
        data-windows-service-update-action
        @click="update"
      >
        <Download v-if="!isLoading" :size="14" class="shrink-0" aria-hidden="true" />
        <span class="min-w-0 truncate">{{ label }}</span>
      </UiButton>
      <p v-if="requestError" role="alert" :title="requestError" class="m-0 mt-2 break-words px-0.5 text-xs text-ui-danger">{{ t("windowsServiceUpdates.failed") }}</p>
    </div>
  </div>
</template>
