<script setup lang="ts">
import type { ActiveNativeDesktop } from "@deskfleet/client/native-desktop"
import { MonitorPlay, X } from "@lucide/vue"
import { computed, onScopeDispose, shallowRef, useId } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import UiButton from "../common/UiButton.vue"

const api = usePlatformClient().nativeDesktop
const account = useAccountSession()
const layout = useLayoutStore()
const { t } = useI18n()
const headingId = useId()

const active = shallowRef<ActiveNativeDesktop[]>(api?.getActive?.() ?? [])
if (api?.onActiveChanged) {
  onScopeDispose(api.onActiveChanged(value => { active.value = value }))
}

const rows = computed(() => {
  const teamId = account?.teamId.value
  const list = teamId ? active.value.filter(item => item.target.teamId === teamId) : active.value
  return list.map(item => {
    const base = item.title || account?.machines.value.find(m => m.id === item.target.machineId)?.name || item.target.machineId
    const suffix = typeof item.display === "number" ? t("desktop.displayName", { number: item.display }) : item.display
    const connecting = item.status === "connecting" || item.status === "starting"
    return {
      ...item,
      label: suffix ? `${base} · ${suffix}` : base,
      statusText: item.status === "connected"
        ? t("desktop.statusConnected")
        : (connecting ? t("desktop.statusConnecting") : t("desktop.statusDisconnected")),
      dotClass: item.status === "connected"
        ? "text-ui-success"
        : (connecting ? "text-ui-warning animate-pulse" : "text-ui-danger"),
    }
  })
})

function present(sessionId: string): void {
  layout.closeCompactPanel()
  void api?.present?.(sessionId)
}

function disconnect(sessionId: string): void {
  void api?.disconnect?.(sessionId)
}
</script>

<template>
  <div
    v-if="rows.length > 0"
    data-active-remote-desktops
    class="app-no-drag shrink-0 border-t border-ui-border px-2 py-2"
  >
    <div class="mb-1 flex items-center justify-between px-2 text-xs text-ui-text-faint">
      <span :id="headingId" class="truncate">{{ t("desktop.activeSessions") }}</span>
      <span class="tabular-nums">{{ rows.length }}</span>
    </div>
    <ul role="list" :aria-labelledby="headingId" class="m-0 flex list-none flex-col gap-1 p-0">
      <li
        v-for="row in rows"
        :key="row.sessionId"
        :data-active-desktop-session="row.sessionId"
        class="flex items-center gap-1 rounded-lg"
        :class="row.presentation !== 'hidden' ? 'bg-ui-accent/10' : 'hover:bg-ui-hover'"
      >
        <button
          type="button"
          data-active-desktop-present
          class="flex min-h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border-0 bg-transparent px-2 py-1 text-left text-sm text-ui-text transition-transform duration-120 ease-out active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ui-accent/55"
          @click="present(row.sessionId)"
        >
          <MonitorPlay :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate font-medium">{{ row.label }}</span>
          <span class="inline-block size-2 shrink-0 rounded-full bg-current" :class="row.dotClass" aria-hidden="true" />
          <span class="sr-only">{{ row.statusText }}</span>
        </button>
        <UiButton
          variant="ghost"
          size="icon"
          data-active-desktop-disconnect
          class="mr-0.5 !h-7 !w-7 rounded-md text-ui-text-faint [&:not(:disabled,[aria-disabled=true])]:hover:bg-ui-text/8 [&:not(:disabled,[aria-disabled=true])]:hover:text-ui-text"
          :label="t('desktop.disconnectTarget', { target: row.label })"
          @click="disconnect(row.sessionId)"
        >
          <X :size="14" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
      </li>
    </ul>
  </div>
</template>
