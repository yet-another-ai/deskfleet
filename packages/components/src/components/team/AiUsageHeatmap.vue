<script setup lang="ts">
import type { AiUsageDay } from "@deskfleet/client/ai-usage"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { computed, onMounted, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import { useScrollFade } from "../../composables/useScrollFade.ts"
import { calendarCells, heatmapLevel } from "../../services/team-ai-usage.ts"

const props = defineProps<{ days: AiUsageDay[]; from: string; to: string; selected?: string }>()
const emit = defineEmits<{ select: [date: string] }>()
const { t, locale } = useI18n()
const scroll = useTemplateRef<HTMLDivElement>("scroll")
const { fadeStyle, measure } = useScrollFade(scroll, { fade: "x", size: "sm" })
const cells = computed(() => calendarCells(props.days))
const maximum = computed(() => Math.max(0, ...props.days.map(day => day.totalTokens)))
const weeks = computed(() => Math.ceil(cells.value.length / 7))
const dateFormat = computed(() => new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), { timeZone: "UTC", dateStyle: "long" }))
const numberFormat = computed(() => new Intl.NumberFormat(intlLocale(locale.value as AppLocale)))
const months = computed(() => {
  const formatter = new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), { timeZone: "UTC", month: "short" })
  let previous = ""
  const labels = Array.from({ length: weeks.value }, (_, week) => {
    const day = cells.value.slice(week * 7, week * 7 + 7).find(day => day)
    if (!day) return ""
    const month = day.date.slice(0, 7)
    if (month === previous) return ""
    previous = month
    return formatter.format(new Date(`${day.date}T00:00:00Z`))
  })
  // A partial opening month may leave too little room before the next label.
  if (labels.slice(1, 3).some(Boolean)) labels[0] = ""
  return labels
})
function description(day: AiUsageDay): string {
  const date = dateFormat.value.format(new Date(`${day.date}T00:00:00Z`))
  if (day.turnCount === 0) return t("aiUsage.dayEmpty", { date })
  if (day.reportedTurnCount === 0) return t("aiUsage.dayUnreported", { date })
  return t("aiUsage.dayTokens", { date, tokens: numberFormat.value.format(day.totalTokens), reported: day.reportedTurnCount, turns: day.turnCount })
}
onMounted(() => {
  if (scroll.value) {
    scroll.value.scrollLeft = scroll.value.scrollWidth
    measure()
  }
})
</script>

<template>
  <div class="flex gap-3">
    <div class="grid shrink-0 grid-rows-7 gap-1 pt-7 text-[10px] leading-3 text-ui-text-muted" aria-hidden="true">
      <span>{{ t("aiUsage.monday") }}</span><span /><span>{{ t("aiUsage.wednesday") }}</span><span /><span>{{ t("aiUsage.friday") }}</span><span /><span />
    </div>
    <div class="ui-scroll-mask flex min-w-0 flex-1" :style="fadeStyle">
      <div ref="scroll" class="min-w-0 flex-1 overflow-x-auto pb-2">
      <div class="min-w-[calc(var(--weeks)*16px)]" :style="{ '--weeks': weeks }">
        <div class="mb-3 grid h-4 grid-cols-[repeat(var(--weeks),minmax(12px,1fr))] gap-1 text-[10px] text-ui-text-muted" aria-hidden="true">
          <span v-for="(month, index) in months" :key="index" class="overflow-visible whitespace-nowrap">{{ month }}</span>
        </div>
        <div class="grid grid-flow-col grid-cols-[repeat(var(--weeks),minmax(12px,1fr))] grid-rows-[repeat(7,12px)] gap-1" :aria-label="t('aiUsage.heatmap')">
          <template v-for="(day, index) in cells" :key="day?.date ?? index">
            <button
              v-if="day"
              type="button"
              class="cursor-pointer rounded-[3px] bg-ui-hover outline-offset-2 data-[level='1']:bg-[color-mix(in_srgb,var(--ui-color-accent)_24%,var(--ui-color-surface))] data-[level='2']:bg-[color-mix(in_srgb,var(--ui-color-accent)_45%,var(--ui-color-surface))] data-[level='3']:bg-[color-mix(in_srgb,var(--ui-color-accent)_70%,var(--ui-color-surface))] data-[level='4']:bg-ui-accent hover:opacity-100 hover:outline-2 focus-visible:outline-2 focus-visible:outline-ui-accent"
              :class="[
                day.date === selected
                  ? 'opacity-100 outline-2 outline-ui-accent hover:outline-ui-accent'
                  : 'hover:outline-ui-text-muted',
                (day.date < from || day.date > to) && day.date !== selected && 'opacity-30',
                day.turnCount > 0 && day.reportedTurnCount === 0 && 'shadow-[inset_0_0_0_1px_var(--ui-color-text-muted)]',
              ]"
              :data-level="heatmapLevel(day, maximum)" :data-usage-date="day.date" :title="description(day)" :aria-label="description(day)" :aria-pressed="day.date === selected"
              @click="emit('select', day.date)"
            />
            <span v-else />
          </template>
        </div>
      </div>
      </div>
    </div>
  </div>
  <div class="mt-4 flex flex-wrap items-center justify-between gap-3 text-xs text-ui-text-muted">
    <span>{{ t("aiUsage.selectDay") }}</span>
    <div class="flex items-center gap-1.5" aria-hidden="true">
      <span class="mr-1">{{ t("aiUsage.less") }}</span>
      <span
        v-for="level in ([0, 1, 2, 3, 4] as const)"
        :key="level"
        class="h-3 w-3 rounded-[3px] bg-ui-hover data-[level='1']:bg-[color-mix(in_srgb,var(--ui-color-accent)_24%,var(--ui-color-surface))] data-[level='2']:bg-[color-mix(in_srgb,var(--ui-color-accent)_45%,var(--ui-color-surface))] data-[level='3']:bg-[color-mix(in_srgb,var(--ui-color-accent)_70%,var(--ui-color-surface))] data-[level='4']:bg-ui-accent"
        :data-level="level"
      />
      <span class="ml-1">{{ t("aiUsage.more") }}</span>
    </div>
  </div>
</template>
