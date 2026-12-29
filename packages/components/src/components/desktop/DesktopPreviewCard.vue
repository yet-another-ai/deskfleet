<script setup lang="ts">
import { ArrowUpRight, ExternalLink, LoaderCircle, MonitorPlay, RefreshCw } from "@lucide/vue"
import { useElementVisibility, useObjectUrl, watchImmediate } from "@vueuse/core"
import { computed, ref, shallowRef, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { DesktopDisplay, DesktopMediaApi } from "@deskfleet/client/desktop-media"
import { useAppearanceStore } from "../../stores/appearance.ts"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import UiContextMenu from "../common/UiContextMenu.vue"
import { UiMenuItem } from "../common/ui-menu.ts"
import { displayLabel } from "./display-label.ts"

const props = defineProps<{ api: DesktopMediaApi; display: DesktopDisplay; displayIndex: number; machineName: string; active: boolean; showMachineName?: boolean; canOpenInNewWindow?: boolean }>()
const emit = defineEmits<{ open: []; openInNewWindow: [] }>()
const { t, locale } = useI18n()
const appearance = useAppearanceStore()
const nativeOpening = ref(false)
const nativeError = shallowRef<unknown>(null)
const displayTitle = computed(() => displayLabel(props.display, props.displayIndex, t))
const visible = useElementVisibility(useTemplateRef<HTMLButtonElement>("preview"))
const frame = shallowRef<Blob>()
const src = useObjectUrl(frame)
const failure = shallowRef<Error>()
const revision = ref(0)
const enabled = computed(() => props.active && visible.value)
const status = computed(() => {
  if (!enabled.value) return t("desktopOverview.paused")
  if (!props.api.preview) return t("desktopOverview.previewUnavailable")
  if (failure.value) return t("desktop.connectionFailed")
  return src.value ? "" : t("desktopOverview.connecting")
})

watchImmediate([enabled, () => props.api, () => props.display.id, revision], ([active, api, id], _, onCleanup) => {
  frame.value = undefined
  failure.value = undefined
  if (!active || !api.preview) return
  let stopped = false
  const unsubscribe = api.preview(id, jpeg => {
    if (stopped) return
    frame.value = new Blob([jpeg.slice().buffer], { type: "image/jpeg" })
    failure.value = undefined
  }, error => {
    if (stopped) return
    frame.value = undefined
    failure.value = error
  })
  onCleanup(() => { stopped = true; unsubscribe() })
})

async function open(): Promise<void> {
  if (nativeOpening.value) return
  if (!props.api.openNative) { emit("open"); return }
  nativeOpening.value = true
  nativeError.value = null
  try {
    await props.api.openNative({ displayId: props.display.id, control: true, locale: locale.value, theme: appearance.isDark ? "dark" : "light" })
  } catch (error) {
    nativeError.value = error
  } finally {
    nativeOpening.value = false
  }
}
</script>

<template>
  <UiContextMenu :label="`${machineName} — ${displayTitle}`" :trigger-class="showMachineName ? 'w-full' : 'w-80 max-w-full'" menu-class="w-48">
    <article class="max-w-full overflow-hidden rounded-xl border border-ui-border bg-ui-surface" :class="showMachineName ? 'w-full' : 'w-80'" :data-preview-display="display.id">
      <button ref="preview" type="button" class="group relative block aspect-video w-full cursor-pointer overflow-hidden bg-ui-desktop text-white focus-visible:outline-2 focus-visible:outline-ui-accent disabled:cursor-wait" :disabled="nativeOpening" :aria-busy="nativeOpening" :aria-label="t('desktopOverview.openDisplay', { machine: machineName, display: displayTitle })" @click="open">
        <img v-if="src" :src="src" class="absolute inset-0 h-full w-full object-contain" alt="" width="320" height="180" draggable="false" />
        <span v-else class="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center text-xs text-white/60">
          <LoaderCircle v-if="enabled && api.preview && !failure" :size="22" class="animate-spin" aria-hidden="true" />
          <MonitorPlay v-else :size="24" :stroke-width="1.5" aria-hidden="true" />
          <span role="status">{{ status }}</span>
        </span>
        <span class="absolute right-2 top-2 flex h-7 w-7 items-center justify-center rounded-lg bg-black/60 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100" :class="nativeOpening ? 'opacity-100' : 'opacity-0'"><LoaderCircle v-if="nativeOpening" :size="16" class="animate-spin" aria-hidden="true" /><ArrowUpRight v-else :size="16" aria-hidden="true" /></span>
      </button>
      <footer class="flex items-center justify-between gap-2 px-3 py-2.5">
        <span class="min-w-0 text-[13px] font-medium">
          <span v-if="showMachineName" class="block truncate">{{ machineName }}</span>
          <span class="block truncate" :class="showMachineName && 'text-xs font-normal text-ui-text-muted'" :title="displayTitle">{{ displayTitle }}</span>
        </span>
        <span v-if="status" class="flex shrink-0 items-center gap-1.5 text-xs text-ui-text-muted"><span class="ui-status-dot text-ui-text-faint" aria-hidden="true" />{{ status }}</span>
      </footer>
      <p v-if="nativeOpening" role="status" class="m-0 border-t border-ui-border px-3 py-2 text-xs text-ui-text-muted">{{ t('desktop.nativeOpening') }}</p>
      <ErrorNotice v-if="nativeError" class="m-3" :title="t('desktop.nativeFailed')" :error="nativeError">
        <UiButton type="button" size="sm" :disabled="nativeOpening" @click="open">{{ t('errors.retry') }}</UiButton>
      </ErrorNotice>
      <div v-if="failure" class="flex flex-col items-start gap-2 border-t border-ui-border px-3 py-3">
        <p role="alert" class="m-0 break-words text-xs text-ui-text-muted">{{ failure.message || t('desktop.connectionFailed') }}</p>
        <UiButton type="button" size="sm" :disabled="!active" @click="revision++"><RefreshCw :size="12" aria-hidden="true" />{{ t('contextMenu.refreshPreview') }}</UiButton>
      </div>
    </article>
    <template #menu>
      <UiMenuItem :icon="MonitorPlay" :disabled="nativeOpening" data-desktop-card-action="open" @select="open">{{ t("contextMenu.openDisplay") }}</UiMenuItem>
      <UiMenuItem v-if="canOpenInNewWindow" :icon="ExternalLink" data-desktop-card-action="open-in-new-window" @select="emit('openInNewWindow')">{{ t("agent.openInNewWindow") }}</UiMenuItem>
      <UiMenuItem :icon="RefreshCw" :disabled="!enabled || !api.preview" data-desktop-card-action="refresh" @select="revision++">{{ t("contextMenu.refreshPreview") }}</UiMenuItem>
    </template>
  </UiContextMenu>
</template>
