<script setup lang="ts">
import { useNavigatorLanguage, watchImmediate } from "@vueuse/core"
import { computed, ref, shallowRef } from "vue"
import { useI18n } from "vue-i18n"
import {
  CSV_ENCODING_OPTIONS,
  decodeCsvBytes,
  parseCsvPreview,
  type CsvManualEncoding,
} from "../../services/csv-preview.ts"
import { decodeDataUrlBytes, type PreviewMode } from "../../services/preview.ts"
import UiScrollArea from "../common/UiScrollArea.vue"

const props = defineProps<{
  src: string
  data?: Uint8Array
  encoding?: CsvManualEncoding
  title: string
  mode: PreviewMode
  localActions: boolean
}>()

const emit = defineEmits<{
  "update:encoding": [encoding: CsvManualEncoding | undefined]
}>()

const { t } = useI18n()
const { language } = useNavigatorLanguage()
const rawBytes = shallowRef<Uint8Array>()
const localEncoding = ref<CsvManualEncoding>()
const loading = ref(true)
const fetchFailed = ref(false)

const selectedEncoding = computed(() => props.encoding ?? localEncoding.value)

function selectEncoding(next: CsvManualEncoding): void {
  localEncoding.value = next
  emit("update:encoding", next)
}

watchImmediate([() => props.src, () => props.data], async ([src, data], _previous, onCleanup) => {
  const abort = new AbortController()
  onCleanup(() => abort.abort())
  localEncoding.value = undefined
  loading.value = true
  fetchFailed.value = false
  rawBytes.value = undefined

  try {
    if (data !== undefined) {
      rawBytes.value = data
    } else if (src.startsWith("data:")) {
      const decoded = decodeDataUrlBytes(src)
      if (!decoded) throw new Error("Invalid data URL")
      rawBytes.value = decoded
    } else {
      const response = await fetch(src, { signal: abort.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (!abort.signal.aborted) rawBytes.value = bytes
    }
  } catch {
    if (!abort.signal.aborted) fetchFailed.value = true
  } finally {
    if (!abort.signal.aborted) loading.value = false
  }
})

const decodedState = computed(() => {
  if (fetchFailed.value || !rawBytes.value) return undefined
  return decodeCsvBytes(rawBytes.value, {
    encoding: selectedEncoding.value,
    locale: language.value,
  })
})

const parsedState = computed(() => {
  const decoded = decodedState.value
  if (!decoded) return undefined
  try {
    return { table: parseCsvPreview(decoded.text), parseError: false }
  } catch {
    return { table: undefined, parseError: true }
  }
})

const showEncodingPicker = computed(() =>
  Boolean(!loading.value && decodedState.value && !decodedState.value.isUtf16Bom),
)
const activeEncoding = computed<CsvManualEncoding | undefined>(() => {
  const enc = decodedState.value?.encoding
  return enc === "utf-16le" || enc === "utf-16be" ? undefined : enc
})
const failed = computed(() =>
  !loading.value && (fetchFailed.value || !decodedState.value || Boolean(parsedState.value?.parseError)),
)
const table = computed(() => parsedState.value?.table)
</script>

<template>
  <div data-csv-preview class="flex min-h-0 min-w-0 flex-1 flex-col">
    <p v-if="loading" class="m-0 px-3 py-2 text-xs text-ui-text-muted" role="status">{{ t('folderPicker.loading') }}</p>
    <template v-else>
      <div
        v-if="showEncodingPicker || table?.truncated"
        class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-ui-border bg-ui-surface px-3 py-1"
      >
        <p v-if="table?.truncated" class="m-0 text-xs text-ui-text-muted" role="status">
          {{ t('files.csvPreviewLimit', { rows: table.rows.length, columns: table.columnCount }) }}
        </p>
        <div v-if="showEncodingPicker" class="ml-auto flex flex-wrap items-center gap-1.5">
          <span class="text-xs text-ui-text-muted">{{ t('files.csvEncoding') }}</span>
          <div role="group" :aria-label="t('files.csvEncoding')" data-csv-encoding-picker class="ui-segmented shrink-0 p-0.5">
            <button
              v-for="option in CSV_ENCODING_OPTIONS"
              :key="option.value"
              type="button"
              :data-csv-encoding="option.value"
              :aria-pressed="activeEncoding === option.value ? 'true' : 'false'"
              class="ui-segment min-h-6 border-0 bg-transparent px-2 py-0.5 font-medium"
              :class="activeEncoding === option.value && 'ui-segment-active'"
              @click="selectEncoding(option.value)"
            >{{ option.label }}</button>
          </div>
        </div>
      </div>
      <p v-if="failed" class="m-0 px-3 py-2 text-xs text-ui-danger" role="alert">
        {{ t(localActions ? 'files.previewUnavailableLocal' : 'files.previewUnavailable') }}
      </p>
      <p v-else-if="!table?.rows.length" class="m-0 px-3 py-2 text-xs text-ui-text-muted">{{ t('files.csvEmpty') }}</p>
      <UiScrollArea v-else orientation="both" :class="mode === 'inline' ? 'max-h-80' : 'min-h-0 flex-1'">
        <table :aria-label="title" class="w-max min-w-full border-separate border-spacing-0 text-left text-xs select-text">
          <thead v-if="table.rows.length > 1" class="sticky top-0 bg-ui-sidebar">
            <tr>
              <th
                v-for="column in table.columnCount"
                :key="column"
                scope="col"
                class="min-w-20 max-w-80 px-3 py-1.5 align-top font-medium whitespace-pre-wrap [overflow-wrap:anywhere] [border-block-end:1px_solid_var(--ui-color-border)] [border-inline-end:1px_solid_var(--ui-color-border)] last:[border-inline-end:0]"
              >{{ table.rows[0]?.[column - 1] }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, index) in (table.rows.length > 1 ? table.rows.slice(1) : table.rows)" :key="index" class="hover:bg-ui-hover">
              <td
                v-for="column in table.columnCount"
                :key="column"
                class="min-w-20 max-w-80 px-3 py-1.5 align-top whitespace-pre-wrap [overflow-wrap:anywhere] [border-block-end:1px_solid_var(--ui-color-border)] [border-inline-end:1px_solid_var(--ui-color-border)] last:[border-inline-end:0]"
              >{{ row[column - 1] }}</td>
            </tr>
          </tbody>
        </table>
      </UiScrollArea>
    </template>
  </div>
</template>
