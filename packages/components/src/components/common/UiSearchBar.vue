<script setup lang="ts">
import { ArrowDown, ArrowUp, CaseSensitive, Regex, WholeWord, X } from "@lucide/vue"
import { useFocus } from "@vueuse/core"
import { computed, nextTick, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import { isImeKeyEvent } from "../../services/ime.ts"

const props = defineProps<{
  open: boolean; label: string; placeholder: string; matchCount: number; activeIndex: number
  invalidRegex: boolean; capped?: boolean; pending?: boolean; error?: boolean; allowEmptyNavigation?: boolean
}>()
const query = defineModel<string>("query", { default: "" })
const caseSensitive = defineModel<boolean>("caseSensitive", { default: false })
const wholeWord = defineModel<boolean>("wholeWord", { default: false })
const regex = defineModel<boolean>("regex", { default: false })
const emit = defineEmits<{ next: []; previous: []; close: []; blur: [] }>()

const { t } = useI18n()
const input = useTemplateRef<HTMLInputElement>("input")
const { focused } = useFocus(input, { preventScroll: true })

const resultLabel = computed(() => {
  if (props.invalidRegex) return t("common.search.invalidRegex")
  if (!query.value) return ""
  if (props.pending) return t("search.loading")
  if (props.error) return t("common.search.failed")
  if (props.matchCount === 0) return t("common.search.noResults")
  if (props.activeIndex < 0) return t("common.search.manyResults", { count: props.matchCount })
  return t("common.search.results", { index: props.activeIndex + 1, count: props.capped ? `${props.matchCount}+` : props.matchCount })
})

const navEnabled = computed(() =>
  !!query.value && !props.invalidRegex && (props.allowEmptyNavigation || !!props.pending || !!props.error || props.matchCount > 0),
)

async function focusInput(): Promise<void> {
  await nextTick()
  focused.value = true
  input.value?.select()
}

watch(() => props.open, value => { if (value) void focusInput() })

function keydown(event: KeyboardEvent): void {
  if (isImeKeyEvent(event)) return
  if (event.key === "Escape") { event.preventDefault(); emit("close") }
  else if ((event.key === "Enter" && event.target === input.value) || event.key === "F3") {
    event.preventDefault()
    if (navEnabled.value) event.shiftKey ? emit("previous") : emit("next")
  } else if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "f") {
    event.preventDefault(); focused.value = true; input.value?.select()
  }
}

defineExpose({ focusInput })
</script>

<template>
  <section v-if="open" role="search" :aria-label="label" class="w-88 max-w-full rounded-lg border border-ui-border bg-ui-surface p-2 text-xs text-ui-text shadow-ui-popover" @keydown.stop="keydown">
    <div class="flex min-w-0 items-center gap-1">
      <input ref="input" v-model="query" type="text" :aria-label="label" :placeholder="placeholder" :aria-invalid="invalidRegex || undefined" class="ui-input flex-1 py-1 text-xs" :class="invalidRegex && 'border-ui-danger'" autocomplete="off" spellcheck="false" @blur="emit('blur')">
      <button type="button" :aria-label="t('common.search.close')" :title="`${t('common.search.close')} (Esc)`" class="ui-button-ghost h-7 w-7 shrink-0 p-0" @click="emit('close')"><X :size="14" aria-hidden="true" /></button>
    </div>
    <div class="mt-1 flex flex-wrap items-center gap-0.5">
      <button type="button" :aria-label="t('common.search.caseSensitive')" :title="t('common.search.caseSensitive')" :aria-pressed="caseSensitive" class="ui-button-ghost h-7 w-7 p-0" :class="caseSensitive && 'ui-nav-active'" @click="caseSensitive = !caseSensitive"><CaseSensitive :size="15" aria-hidden="true" /></button>
      <button type="button" :aria-label="t('common.search.wholeWord')" :title="t('common.search.wholeWord')" :aria-pressed="wholeWord" class="ui-button-ghost h-7 w-7 p-0" :class="wholeWord && 'ui-nav-active'" @click="wholeWord = !wholeWord"><WholeWord :size="15" aria-hidden="true" /></button>
      <button type="button" :aria-label="t('common.search.regex')" :title="t('common.search.regex')" :aria-pressed="regex" class="ui-button-ghost h-7 w-7 p-0" :class="regex && 'ui-nav-active'" @click="regex = !regex"><Regex :size="15" aria-hidden="true" /></button>
      <span role="status" aria-live="polite" class="min-w-0 flex-1 px-1 text-ui-text-muted" :class="(invalidRegex || error) && 'text-ui-danger'">{{ resultLabel }}</span>
      <button type="button" :aria-label="t('common.search.previous')" :title="`${t('common.search.previous')} (Shift+Enter)`" :disabled="!navEnabled" class="ui-button-ghost h-7 w-7 p-0" @click="emit('previous')"><ArrowUp :size="14" aria-hidden="true" /></button>
      <button type="button" :aria-label="t('common.search.next')" :title="`${t('common.search.next')} (Enter)`" :disabled="!navEnabled" class="ui-button-ghost h-7 w-7 p-0" @click="emit('next')"><ArrowDown :size="14" aria-hidden="true" /></button>
    </div>
  </section>
</template>
