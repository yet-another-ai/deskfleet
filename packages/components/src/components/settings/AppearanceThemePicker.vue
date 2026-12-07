<script setup lang="ts">
import { vSpringHover } from "../../directives/spring.ts"
import { Check, Moon, Sun, SunMoon } from "@lucide/vue"
import { RadioGroupItem, RadioGroupRoot } from "reka-ui"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import type { AppearanceSettings } from "@deskfleet/client/appearance"
import { themePickerPreviewVars, useAppearanceStore } from "../../stores/appearance.ts"

defineProps<{ modelValue: AppearanceSettings["theme"]; disabled?: boolean }>()
const emit = defineEmits<{ "update:modelValue": [value: AppearanceSettings["theme"]] }>()
const { t } = useI18n()
const appearance = useAppearanceStore()
const previewVars = computed(() => themePickerPreviewVars(appearance.activeThemeHue))
const options = [
  { value: "light", label: "appearance.light", icon: Sun },
  { value: "dark", label: "appearance.dark", icon: Moon },
  { value: "system", label: "appearance.followSystem", icon: SunMoon },
] as const
const miniPalettes = {
  light: {
    "--mini-canvas": "#fbfbfd",
    "--mini-sidebar": "#f0f1f6",
    "--mini-surface": "#ffffff",
    "--mini-line": "#c3c8d7",
    "--mini-border": "#e3e6ed",
    "--mini-accent": "var(--ui-color-mini-accent-light, #6674df)",
    "--mini-bubble": "var(--ui-color-mini-bubble-light, #e8ebfc)",
  },
  dark: {
    "--mini-canvas": "#191b23",
    "--mini-sidebar": "#13151c",
    "--mini-surface": "#262a35",
    "--mini-line": "#50576c",
    "--mini-border": "#303443",
    "--mini-accent": "var(--ui-color-mini-accent-dark, #97a3ff)",
    "--mini-bubble": "var(--ui-color-mini-bubble-dark, #313753)",
  },
} as const
</script>

<template>
  <RadioGroupRoot :model-value="modelValue" :disabled="disabled" :aria-label="t('appearance.theme')" :style="previewVars" class="grid grid-cols-3 gap-3" @update:model-value="emit('update:modelValue', $event as AppearanceSettings['theme'])">
    <RadioGroupItem v-for="option in options" :key="option.value" :value="option.value" :data-appearance-theme="option.value" :aria-label="t(option.label)" class="group min-w-0 cursor-pointer rounded-xl border-2 border-transparent p-1 text-left ui-motion duration-[var(--ui-duration-base)] hover:bg-ui-hover data-[state=checked]:border-ui-accent data-[state=checked]:bg-ui-accent/6 data-[state=checked]:hover:bg-ui-accent/12 disabled:cursor-default disabled:op-50">
      <div v-spring-hover="-2" class="relative h-28 overflow-hidden rounded-lg border border-ui-border transition-shadow duration-[var(--ui-duration-base)] ease-[var(--ui-ease-out)] group-data-[state=checked]:shadow-ui-raised group-[:not([data-disabled]):hover]:shadow-ui-raised max-[1050px]:h-[94px]" :data-mode="option.value" aria-hidden="true">
        <div
          v-for="palette in option.value === 'system' ? (['light', 'dark'] as const) : ([option.value] as const)"
          :key="palette"
          :data-palette="palette"
          :style="miniPalettes[palette]"
          class="absolute inset-0 grid grid-cols-[28%_1fr] grid-rows-[19px_1fr] bg-[var(--mini-canvas)]"
          :class="option.value === 'system' && palette === 'dark' && '[clip-path:polygon(50%_0,100%_0,100%_100%,50%_100%)]'"
        >
          <div class="col-span-full flex items-center gap-[3px] border-b border-[var(--mini-border)] px-[7px]">
            <i v-for="dot in 3" :key="dot" class="size-1 rounded-full bg-[var(--mini-line)]" />
            <span class="ml-auto h-[3px] w-7 rounded-[2px] bg-[var(--mini-border)]" />
          </div>
          <div class="relative flex flex-col gap-[5px] border-r border-[var(--mini-border)] bg-[var(--mini-sidebar)] px-[5px] py-2">
            <span class="mb-[3px] flex h-[9px] items-center gap-1 rounded-[3px] px-[3px] py-0.5">
              <i class="size-1.5 rounded-[2px] bg-[var(--mini-accent)]" />
              <b class="h-[3px] w-[70%] rounded-[2px] bg-[var(--mini-line)]" />
            </span>
            <span v-for="(isNavActive, navIdx) in [true, false, false]" :key="navIdx" class="flex h-[9px] items-center gap-1 rounded-[3px] px-[3px] py-0.5" :class="isNavActive && 'bg-[var(--mini-bubble)]'">
              <i class="size-1 rounded-[1px]" :class="isNavActive ? 'bg-[var(--mini-accent)]' : 'bg-[var(--mini-line)]'" />
              <b class="h-0.5 w-[60%] rounded-[2px]" :class="isNavActive ? 'bg-[var(--mini-accent)]' : 'bg-[var(--mini-line)]'" />
            </span>
            <span class="absolute bottom-[7px] left-2 size-[7px] rounded-full bg-[var(--mini-line)]" />
          </div>
          <div class="relative px-[9px] pt-[9px] pb-[26px]">
            <div class="ml-auto w-[70%] rounded-[5px_5px_1px_5px] bg-[var(--mini-bubble)] p-1.5">
              <span class="block h-[3px] rounded-[2px] bg-[var(--mini-line)]" />
              <span class="mt-1 block h-[3px] w-[65%] rounded-[2px] bg-[var(--mini-line)]" />
            </div>
            <div class="relative mt-[9px] pl-[11px]">
              <i class="absolute top-0 left-0 size-1.5 rounded-[2px] bg-[var(--mini-accent)]" />
              <span class="mb-1 block h-[3px] rounded-[2px] bg-[var(--mini-line)]" />
              <span class="mb-1 block h-[3px] rounded-[2px] bg-[var(--mini-line)]" />
              <span class="mb-1 block h-[3px] w-[55%] rounded-[2px] bg-[var(--mini-line)]" />
            </div>
            <div class="absolute inset-x-2 bottom-[7px] flex h-4 items-center justify-between rounded-[4px] border border-[var(--mini-border)] bg-[var(--mini-surface)] px-[5px] py-1">
              <span class="h-0.5 w-[40%] bg-[var(--mini-line)]" />
              <i class="size-[7px] rounded-[2px] bg-[var(--mini-accent)]" />
            </div>
          </div>
        </div>
      </div>
      <div class="flex items-center gap-2 px-1.5 pb-1 pt-2.5 text-[13px] font-medium">
        <component :is="option.icon" :size="14" :stroke-width="1.75" class="shrink-0 text-ui-text-muted" aria-hidden="true" />
        <span class="truncate">{{ t(option.label) }}</span>
        <span class="ml-auto flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-ui-border-strong ui-motion group-data-[state=checked]:border-ui-accent group-data-[state=checked]:bg-ui-accent group-data-[state=checked]:text-ui-canvas">
          <Check v-if="modelValue === option.value" :size="11" :stroke-width="2.5" class="ui-pop-in" aria-hidden="true" />
        </span>
      </div>
    </RadioGroupItem>
  </RadioGroupRoot>
</template>
