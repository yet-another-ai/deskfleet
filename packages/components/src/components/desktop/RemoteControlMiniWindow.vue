<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import { Radio } from "@lucide/vue"
import type { RemoteControlMiniApi, RemoteControlMiniController, RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { initials } from "../../services/agent-format.ts"

const props = defineProps<{ api: RemoteControlMiniApi }>()
const { t } = useI18n()
const controllers = ref<RemoteControlMiniController[]>([])
const loadError = shallowRef<unknown>()
let disposed = false
let revision = 0

function apply(state: RemoteControlMiniState): void {
  if (!disposed) controllers.value = state.controllers
}
const unsubscribe = props.api.onChanged(state => { ++revision; apply(state) })

function displayName(controller: RemoteControlMiniController): string {
  const name = controller.name?.trim()
  return name || t("remoteControl.mini.unknown")
}
function avatarText(controller: RemoteControlMiniController): string {
  return controller.name?.trim() ? initials(controller.name) : "?"
}
function subtitle(controller: RemoteControlMiniController): string {
  return controller.email?.trim() || t("remoteControl.mini.controlling")
}
const visibleControllers = computed(() => controllers.value.slice(0, 4))

onMounted(() => {
  const requested = revision
  void props.api.state().then(state => {
    if (requested === revision) apply(state)
  }).catch(error => {
    if (!disposed) loadError.value = error
  })
})
onBeforeUnmount(() => { disposed = true; unsubscribe() })
</script>

<template>
  <section
    class="app-drag flex h-full w-full flex-col overflow-hidden rounded-[14px] border border-ui-border-strong bg-ui-surface text-ui-text shadow-ui-raised"
    role="status"
    aria-live="polite"
    :aria-label="t('remoteControl.mini.label')"
    data-testid="remote-control-mini"
  >
    <header class="flex h-7 shrink-0 items-center gap-1.5 border-b border-ui-border px-3">
      <Radio :size="13" :stroke-width="2" class="shrink-0 text-ui-danger" aria-hidden="true" />
      <span class="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-ui-text-muted">{{ t("remoteControl.mini.title") }}</span>
      <span class="ui-status-dot shrink-0 text-ui-danger" aria-hidden="true" />
    </header>
    <ul class="flex min-h-0 flex-1 flex-col overflow-hidden">
      <li
        v-for="controller in visibleControllers"
        :key="controller.peerId"
        class="flex h-11 shrink-0 items-center gap-2.5 px-3"
        :data-controller-peer-id="controller.peerId"
        :title="controller.email || undefined"
      >
        <span class="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ui-avatar text-xs font-semibold text-ui-avatar-text" aria-hidden="true">
          {{ avatarText(controller) }}
        </span>
        <div class="min-w-0 flex-1">
          <p class="m-0 truncate text-[13px] font-semibold leading-4">{{ displayName(controller) }}</p>
          <p class="m-0 mt-0.5 truncate text-[11px] leading-4 text-ui-text-muted">{{ subtitle(controller) }}</p>
        </div>
      </li>
    </ul>
    <p v-if="loadError && !visibleControllers.length" class="m-0 px-3 pb-2 text-[11px] text-ui-danger" role="alert">{{ t("remoteControl.mini.unavailable") }}</p>
  </section>
</template>
