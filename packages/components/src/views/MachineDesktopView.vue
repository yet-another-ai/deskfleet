<script setup lang="ts">
import { ArrowLeft, MonitorPlay } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useRoute, useRouter } from "vue-router"
import UiButton from "../components/common/UiButton.vue"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { defineRecoverableAsyncComponent } from "../services/async-component.ts"
import { useFleetStore } from "../stores/fleet.ts"
import { useLayoutStore } from "../stores/layout.ts"

const platformClient = usePlatformClient()
const platform = platformClient.platform
const DesktopView = defineRecoverableAsyncComponent(() => import("./DesktopView.vue"), {
  allowReload: () => platform === "web",
})

const props = defineProps<{ machineId: string }>()
const { t } = useI18n()
const route = useRoute()
const router = useRouter()
const fleet = useFleetStore()
const layout = useLayoutStore()

const machine = computed(() => fleet.findMachine(props.machineId))
const desktopDisplay = computed(() => {
  const value = typeof route.query.display === "string" ? Number(route.query.display) : NaN
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined
})

watchImmediate(() => machine.value?.local, local => {
  if (local) void router.replace({ name: "machine-control", params: { machineId: props.machineId } })
})

function goBack(): void {
  const state = window.history.state as { back?: string | null } | null
  if (state?.back != null) router.back()
  else if (layout.chromelessRouteDiverged) layout.returnToScopedRoute()
  else void router.push({ name: "machine-control", params: { machineId: props.machineId } })
}
</script>

<template>
  <header
    class="app-drag titlebar-overlay-inset box-content flex h-12 shrink-0 items-center gap-2 border-b border-ui-border pr-3"
    :class="platform === 'darwin' ? 'pl-20' : 'pl-3'"
    data-machine-desktop-header
  >
    <UiButton variant="ghost" size="icon" class="app-no-drag" :label="t('toolbar.back')" @click="goBack">
      <ArrowLeft :size="16" :stroke-width="1.75" aria-hidden="true" />
    </UiButton>
    <MonitorPlay :size="15" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
    <span class="min-w-0 flex-1 truncate text-sm font-medium">{{ machine ? `${machine.name} — ${t("remoteControl.desktop")}` : t("remoteControl.desktop") }}</span>
  </header>
  <div v-if="!machine?.local" class="flex min-h-0 flex-1 flex-col p-3">
    <DesktopView
      :key="machineId"
      :machine-id="machineId"
      :initial-display-id="desktopDisplay"
      :auto-connect="route.query.connect === '1'"
    />
  </div>
</template>
