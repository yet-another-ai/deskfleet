<script setup lang="ts">
import { symbolicShadeValues } from "@proj-airi/chromatic"
import { computed, onScopeDispose } from "vue"
import { useI18n } from "vue-i18n"
import { useInertialRange } from "../../composables/useInertialRange.ts"
import { chromaticShadeHex, useAppearanceStore } from "../../stores/appearance.ts"
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"

defineProps<{ disabled?: boolean }>()
const { t } = useI18n()
const appearance = useAppearanceStore()

const customized = computed(() => appearance.activeThemeHue !== null || appearance.settings.themeHueDynamic)

const { value: hue, startDrag, moveDrag, endDrag, onInput, onChange, onKeydown } = useInertialRange({
  value: () => appearance.themeHue,
  min: 0,
  max: 360,
  enabled: () => appearance.ready && !appearance.settings.themeHueDynamic,
  preview: value => appearance.previewThemeHue(value),
  commit: value => appearance.set({ themeHue: value, themeHueDynamic: false }),
  afterCommit() {
    if (!appearance.error) appearance.previewThemeHue(null)
  },
})
// Preview belongs to the mounted editor; late saves cannot clean up a new editor.
onScopeDispose(() => appearance.previewThemeHue(null))

async function toggleDynamic(enabled: boolean): Promise<void> {
  await appearance.set({ themeHueDynamic: enabled })
  if (enabled && appearance.settings.themeHueDynamic && !appearance.error) appearance.previewThemeHue(null)
}

async function reset(): Promise<void> {
  await appearance.set({ themeHue: null, themeHueDynamic: false })
  if (!appearance.error) appearance.previewThemeHue(null)
}
</script>

<template>
  <section data-theme-color class="mt-5 border-t border-ui-border pt-5" aria-labelledby="appearance-theme-color-label">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h2 id="appearance-theme-color-label" class="m-0 text-sm font-medium">{{ t("appearance.themeColor") }}</h2>
        <p id="appearance-theme-color-description" class="mb-0 mt-1 text-xs leading-relaxed text-ui-text-muted">{{ t("appearance.themeColorHint") }}</p>
      </div>
      <div class="flex items-center gap-4">
        <div class="flex items-center gap-2">
          <span id="appearance-theme-color-rgb-label" class="text-xs font-medium text-ui-text-muted">{{ t("appearance.themeColorRgb") }}</span>
          <UiSwitch
            :model-value="appearance.settings.themeHueDynamic"
            :disabled="disabled"
            aria-labelledby="appearance-theme-color-rgb-label"
            aria-describedby="appearance-theme-color-description"
            @update:model-value="toggleDynamic($event)"
          />
        </div>
        <UiButton
          data-theme-color-reset
          variant="ghost"
          size="sm"
          :disabled="disabled || !customized"
          @click="reset()"
        >
          {{ t("appearance.resetThemeColor") }}
        </UiButton>
      </div>
    </div>

    <div class="mt-3 flex flex-col gap-2">
      <input
        id="appearance-theme-hue"
        data-theme-hue-slider
        type="range"
        min="0"
        max="360"
        step="0.01"
        :value="hue"
        :disabled="!appearance.ready || appearance.settings.themeHueDynamic"
        :aria-label="t('appearance.themeColorHue')"
        aria-describedby="appearance-theme-color-description"
        class="chromatic-hue-slider my-0.5 h-6 w-full cursor-pointer touch-none appearance-none rounded-md bg-[linear-gradient(to_right,oklch(85%_0.2_0),oklch(85%_0.2_60),oklch(85%_0.2_120),oklch(85%_0.2_180),oklch(85%_0.2_240),oklch(85%_0.2_300),oklch(85%_0.2_360))] outline-none transition-opacity duration-[var(--ui-duration-base)] ease-[var(--ui-ease-out)] [--thumb-bg:#525252] [--thumb-border:#737373] [--thumb-hover-bg:#262626] disabled:cursor-not-allowed disabled:opacity-25 dark:[--thumb-bg:#f5f5f5] dark:[--thumb-border:#ffffff] dark:[--thumb-hover-bg:#d4d4d4] light:[--thumb-bg:#525252] light:[--thumb-border:#737373] light:[--thumb-hover-bg:#262626]"
        @input="onInput"
        @change="onChange"
        @keydown="onKeydown"
        @pointerdown="startDrag"
        @pointermove="moveDrag"
        @pointerup="endDrag"
        @pointercancel="endDrag"
        @lostpointercapture="endDrag"
      >
      <div
        data-theme-shade-bar
        aria-hidden="true"
        class="flex min-h-6 overflow-hidden rounded-md text-center font-mono text-[10px] leading-tight"
      >
        <span
          v-for="shade in symbolicShadeValues"
          :key="shade"
          :data-theme-shade="shade"
          class="flex min-h-6 min-w-0 flex-1 select-none items-center justify-center py-1"
          :class="shade >= 600 ? 'text-white' : 'text-[#1b1f2b]'"
          :style="{ backgroundColor: chromaticShadeHex(shade, appearance.themeHue) }"
        >{{ shade }}</span>
      </div>
    </div>
  </section>
</template>

<style scoped>
.chromatic-hue-slider::-webkit-slider-thumb {
  appearance: none;
  width: 0.25rem;
  height: 2rem;
  border-radius: 0.25rem;
  background: var(--thumb-bg);
  border: 1.5px solid var(--thumb-border);
  box-shadow: 0 2px 6px rgb(0 0 0 / 28%);
  cursor: col-resize;
  transition:
    background-color 200ms var(--ui-ease-out),
    width 200ms var(--ui-ease-out),
    height 200ms var(--ui-ease-out),
    transform 200ms var(--ui-ease-out);
}

.chromatic-hue-slider:not(:disabled):hover::-webkit-slider-thumb {
  width: 0.375rem;
  height: 2.125rem;
  background: var(--thumb-hover-bg);
}

.chromatic-hue-slider::-moz-range-thumb {
  appearance: none;
  width: 0.25rem;
  height: 2rem;
  border-radius: 0.25rem;
  background: var(--thumb-bg);
  border: 1.5px solid var(--thumb-border);
  box-shadow: 0 2px 6px rgb(0 0 0 / 28%);
  cursor: col-resize;
  transition:
    background-color 200ms var(--ui-ease-out),
    width 200ms var(--ui-ease-out),
    height 200ms var(--ui-ease-out),
    transform 200ms var(--ui-ease-out);
}

.chromatic-hue-slider:not(:disabled):hover::-moz-range-thumb {
  width: 0.375rem;
  height: 2.125rem;
  background: var(--thumb-hover-bg);
}

@media (prefers-reduced-motion: reduce) {
  .chromatic-hue-slider::-webkit-slider-thumb { transition: none; }
  .chromatic-hue-slider::-moz-range-thumb { transition: none; }
}
</style>
