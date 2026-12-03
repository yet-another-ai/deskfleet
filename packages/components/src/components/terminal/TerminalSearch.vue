<script setup lang="ts">
import { useDebounceFn } from "@vueuse/core"
import { SearchAddon, type ISearchOptions, type ISearchResultChangeEvent } from "@xterm/addon-search"
import type { IDisposable, Terminal } from "@xterm/xterm"
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import UiSearchBar from "../common/UiSearchBar.vue"

const props = defineProps<{ terminal: Terminal }>()
const { t } = useI18n()
const bar = useTemplateRef<InstanceType<typeof UiSearchBar>>("bar")
const isOpen = ref(false)
const query = ref("")
const caseSensitive = ref(false)
const wholeWord = ref(false)
const regex = ref(false)
const results = ref<ISearchResultChangeEvent>({ resultIndex: -1, resultCount: 0 })
let addon: SearchAddon | undefined
let subscription: IDisposable | undefined

const invalidRegex = computed(() => {
  if (!regex.value || !query.value) return false
  try { new RegExp(query.value); return false }
  catch { return true }
})

function clear(): void {
  addon?.clearDecorations()
  if (addon) props.terminal.clearSelection()
  results.value = { resultIndex: -1, resultCount: 0 }
}

function find(previous = false, incremental = false): void {
  delayedFind.cancel()
  if (!isOpen.value || !addon) return
  if (!query.value || invalidRegex.value) { clear(); return }
  const options: ISearchOptions = {
    caseSensitive: caseSensitive.value,
    wholeWord: wholeWord.value,
    regex: regex.value,
    incremental,
    // The terminal remains dark in both application themes.
    decorations: {
      matchBackground: "#725c35",
      matchOverviewRuler: "#e5b567",
      activeMatchBackground: "#3d4e78",
      activeMatchBorder: "#99a7ff",
      activeMatchColorOverviewRuler: "#99a7ff",
    },
  }
  if (previous) addon.findPrevious(query.value, options)
  else addon.findNext(query.value, options)
}

const delayedFind = useDebounceFn(() => find(false, true), 120)
function scheduleFind(): void {
  delayedFind.cancel()
  if (!isOpen.value) return
  if (!query.value || invalidRegex.value) clear()
  else void delayedFind()
}
watch(query, scheduleFind)
watch([caseSensitive, wholeWord, regex], () => {
  // SearchAddon 0.16.0 does not invalidate cached highlights when only options change.
  addon?.clearDecorations()
  scheduleFind()
})

async function open(): Promise<void> {
  if (!addon) {
    addon = new SearchAddon()
    props.terminal.loadAddon(addon)
    subscription = addon.onDidChangeResults(value => { results.value = value })
  }
  const selection = props.terminal.getSelection()
  if (selection && !/[\r\n]/.test(selection)) query.value = selection
  isOpen.value = true
  await bar.value?.focusInput()
  find(false, true)
}

function close(): void {
  delayedFind.cancel()
  isOpen.value = false
  clear()
  props.terminal.focus()
}

/** A history reset invalidates matches without stealing focus from the viewer. */
function reset(): void {
  delayedFind.cancel()
  query.value = ""
  clear()
}

onBeforeUnmount(() => {
  delayedFind.cancel()
  subscription?.dispose()
  addon?.dispose()
})

defineExpose({ open, close, reset, isOpen })
</script>

<template>
  <UiSearchBar
    ref="bar" v-model:query="query" v-model:case-sensitive="caseSensitive" v-model:whole-word="wholeWord" v-model:regex="regex"
    :open="isOpen" :label="t('terminal.searchLabel')" :placeholder="t('terminal.searchPlaceholder')"
    :match-count="results.resultCount" :active-index="results.resultIndex" :invalid-regex="invalidRegex" allow-empty-navigation
    @next="find()" @previous="find(true)" @close="close" @blur="addon?.clearActiveDecoration()"
  />
</template>
