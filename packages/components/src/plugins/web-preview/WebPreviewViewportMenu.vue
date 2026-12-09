<script setup lang="ts">
import { Check, Monitor, MonitorSmartphone, RotateCcw, Smartphone, Tablet } from "@lucide/vue"
import { PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from "reka-ui"
import { computed, ref, watch } from "vue"
import { useI18n } from "vue-i18n"
import {
  clampWebPreviewDimension,
  WEB_PREVIEW_VIEWPORT_PRESETS,
  type WebPreviewViewport,
  type WebPreviewViewportPreset,
} from "./web-preview.ts"
import SpringSurface from "../../components/common/SpringSurface.ts"
import UiButton from "../../components/common/UiButton.vue"

const props = defineProps<{
  viewport: WebPreviewViewport
  fitToStage: boolean
  scale: number
  disabled?: boolean
}>()
const emit = defineEmits<{ "update:viewport": [WebPreviewViewport]; "update:fitToStage": [boolean] }>()

const { t } = useI18n()
const open = ref(false)
const customWidth = ref("1280")
const customHeight = ref("800")

watch(() => props.viewport, value => {
  if (value.mode !== "fixed") return
  customWidth.value = String(value.width)
  customHeight.value = String(value.height)
}, { immediate: true })

const iconFor = (id: WebPreviewViewportPreset["id"]) => (id === "mobile" ? Smartphone : id === "tablet" ? Tablet : Monitor)
const isPreset = (preset: WebPreviewViewportPreset) => props.viewport.mode === "fixed"
  && ((props.viewport.width === preset.width && props.viewport.height === preset.height)
    || (props.viewport.width === preset.height && props.viewport.height === preset.width))

const triggerIcon = computed(() => {
  if (props.viewport.mode !== "fixed") return MonitorSmartphone
  if (props.viewport.width <= 540) return Smartphone
  return props.viewport.width <= 1080 ? Tablet : Monitor
})
const triggerBadge = computed(() => {
  if (props.viewport.mode !== "fixed") return null
  const dims = `${props.viewport.width}×${props.viewport.height}`
  return props.scale < 0.995 ? `${dims} · ${Math.round(props.scale * 100)}%` : dims
})

function applyCustom(): void {
  const width = clampWebPreviewDimension(Number(customWidth.value.replace(/\D+/gu, "")))
  const height = clampWebPreviewDimension(Number(customHeight.value.replace(/\D+/gu, "")))
  customWidth.value = String(width)
  customHeight.value = String(height)
  emit("update:viewport", { mode: "fixed", width, height })
}
</script>

<template>
  <PopoverRoot v-model:open="open">
    <PopoverTrigger
      :as="UiButton"
      variant="ghost"
      :size="triggerBadge ? 'sm' : 'icon'"
      :label="t('webPreview.viewport')"
      :disabled="disabled"
      data-web-preview-viewport-trigger
      class="shrink-0 gap-1.5"
    >
      <component :is="triggerIcon" :size="15" :stroke-width="1.75" aria-hidden="true" />
      <span v-if="triggerBadge" class="text-xs font-medium tabular-nums">{{ triggerBadge }}</span>
    </PopoverTrigger>
    <PopoverPortal>
      <PopoverContent :as="SpringSurface" side="bottom" align="end" :side-offset="4" :collision-padding="8" :aria-label="t('webPreview.viewport')" class="app-no-drag ui-menu z-50 flex w-64 max-w-[calc(100vw-1rem)] flex-col">
        <button type="button" data-web-preview-viewport-preset="responsive" class="ui-menu-item" @click="emit('update:viewport', { mode: 'responsive' }); open = false">
          <MonitorSmartphone :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ t('webPreview.viewportResponsive') }}</span>
          <span class="flex w-4 shrink-0 justify-end"><Check v-if="viewport.mode === 'responsive'" :size="14" aria-hidden="true" /></span>
        </button>

        <div class="-mx-1 my-1 h-px bg-ui-border" role="separator" />

        <button v-for="preset in WEB_PREVIEW_VIEWPORT_PRESETS" :key="preset.id" type="button" :data-web-preview-viewport-preset="preset.id" class="ui-menu-item" @click="emit('update:viewport', { mode: 'fixed', width: preset.width, height: preset.height }); open = false">
          <component :is="iconFor(preset.id)" :size="14" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">{{ t(`webPreview.viewportPresets.${preset.id}`) }}</span>
          <span class="text-xs text-ui-text-muted tabular-nums">{{ preset.width }}×{{ preset.height }}</span>
          <span class="flex w-4 shrink-0 justify-end"><Check v-if="isPreset(preset)" :size="14" aria-hidden="true" /></span>
        </button>

        <div class="-mx-1 my-1 h-px bg-ui-border" role="separator" />

        <form class="flex flex-col gap-2 px-1.5 py-1" @submit.prevent="applyCustom">
          <div class="flex items-center gap-1.5">
            <input v-model="customWidth" type="text" inputmode="numeric" :aria-label="t('webPreview.viewportWidth')" data-web-preview-viewport-width class="ui-input h-8 min-w-0 flex-1 px-2 text-center text-xs tabular-nums" />
            <span class="select-none text-xs text-ui-text-muted" aria-hidden="true">×</span>
            <input v-model="customHeight" type="text" inputmode="numeric" :aria-label="t('webPreview.viewportHeight')" data-web-preview-viewport-height class="ui-input h-8 min-w-0 flex-1 px-2 text-center text-xs tabular-nums" />
            <UiButton type="submit" size="sm" variant="primary" data-web-preview-viewport-apply class="h-8 shrink-0 px-2.5 text-xs">{{ t('webPreview.open') }}</UiButton>
          </div>
          <div v-if="viewport.mode === 'fixed'" class="flex items-center justify-between gap-2">
            <button type="button" data-web-preview-viewport-rotate class="ui-text-button h-7 px-2 text-xs" @click="emit('update:viewport', { mode: 'fixed', width: viewport.height, height: viewport.width })">
              <RotateCcw :size="13" aria-hidden="true" />{{ t('webPreview.viewportRotate') }}
            </button>
            <div class="ui-segmented p-0.5">
              <button type="button" data-web-preview-viewport-fit class="ui-segment px-2 py-0.5 text-xs" :class="fitToStage && 'ui-segment-active'" :aria-pressed="fitToStage" @click="emit('update:fitToStage', true)">{{ t('webPreview.viewportFit') }}</button>
              <button type="button" class="ui-segment px-2 py-0.5 text-xs" :class="!fitToStage && 'ui-segment-active'" :aria-pressed="!fitToStage" @click="emit('update:fitToStage', false)">100%</button>
            </div>
          </div>
        </form>
      </PopoverContent>
    </PopoverPortal>
  </PopoverRoot>
</template>
