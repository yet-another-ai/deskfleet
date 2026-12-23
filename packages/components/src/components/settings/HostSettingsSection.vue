<script setup lang="ts">
import { ChevronDown, RotateCcw } from "@lucide/vue"
import { computed, reactive, ref } from "vue"
import { useI18n } from "vue-i18n"
import {
  getHostSettingValue,
  HOST_SETTING_BY_KEY,
  HOST_SETTING_DEFINITIONS,
  hostSettingsPatchSchema,
  type HostSettingDefinition,
  type HostSettingKey,
  type HostSettingsPatch,
  type HostSettingsSectionKey,
} from "@deskfleet/protocol/host-settings"
import { useHostSettings, type HostSettingsState } from "../../composables/useHostSettings.ts"
import UiButton from "../common/UiButton.vue"
import UiNumberField from "../common/UiNumberField.vue"
import UiSelect from "../common/UiSelect.vue"
import UiSwitch from "../common/UiSwitch.vue"
import { hostSettingPresentation } from "./host-setting-ui.ts"
import SettingsRow from "./SettingsRow.vue"

const SYSTEM_SHELL_VALUE = "__system__"
const CUSTOM_SHELL_VALUE = "__custom__"

const props = withDefaults(defineProps<{
  prefix?: HostSettingsSectionKey
  keys?: readonly HostSettingKey[]
  state?: HostSettingsState
  advancedLabelKey?: string
  showFeedback?: boolean
}>(), {
  showFeedback: true,
})

const { t } = useI18n()
const store = props.state ?? useHostSettings()
const advanced = ref(false)
const customShellEditing = reactive<Record<string, boolean>>({})
const customShellDraft = reactive<Record<string, string>>({})
const customShellError = reactive<Record<string, string | null>>({})
const stringListDraft = reactive<Record<string, string | undefined>>({})
const stringListError = reactive<Record<string, string | null>>({})

const definitions = computed<HostSettingDefinition[]>(() => {
  if (props.keys) return props.keys.map(key => HOST_SETTING_BY_KEY[key])
  if (props.prefix) {
    const start = `${props.prefix}.`
    return HOST_SETTING_DEFINITIONS.filter(def => def.key.startsWith(start))
  }
  return [...HOST_SETTING_DEFINITIONS]
})

const attachedByParent = computed(() => {
  const map = new Map<HostSettingKey, HostSettingDefinition>()
  for (const def of definitions.value) {
    if (def.kind === "integer" && def.attachedTo) map.set(def.attachedTo, def)
  }
  return map
})

const rows = computed(() => definitions.value.filter(def => !def.attachedTo))
const firstAdvancedKey = computed(() => rows.value.find(def => def.advanced)?.key)
const advancedRowIds = computed(() =>
  rows.value.filter(def => def.advanced).map(def => rowIdOf(def)).join(" "),
)

const busy = computed(() => store.busy.value || !store.snapshot.value)
const statusText = computed(() => {
  if (store.choosingKey.value) return t("settings.choosingFolder")
  if (store.isLoading.value) return store.snapshot.value ? t("catalog.saving") : t("settings.loading")
  return null
})

function ui(def: HostSettingDefinition) {
  return hostSettingPresentation(def)
}
function rowIdOf(def: HostSettingDefinition): string {
  return ui(def).rowId ?? `host-setting-${def.key.replaceAll(".", "-")}-row`
}

function valueOf(def: HostSettingDefinition): unknown {
  if (!store.snapshot.value) return def.defaultValue
  return getHostSettingValue(store.snapshot.value.values, def.key)
}

function enumOptions(def: HostSettingDefinition) {
  const optionKeys = ui(def).optionKeys
  return (def.options ?? []).map(value => ({
    value,
    label: t(optionKeys?.[value]?.labelKey ?? value),
  }))
}

function selectedOptionDescription(def: HostSettingDefinition): string | null {
  const options = def.options ?? []
  const current = String(valueOf(def) ?? options[0] ?? "")
  const key = ui(def).optionKeys?.[current]?.descriptionKey
  return key ? t(key) : null
}

function directoryDisplayPath(def: HostSettingDefinition): string | null {
  if (!store.snapshot.value) return null
  const value = valueOf(def) as string | null
  if (value !== null) return value
  return def.key === "worktrees.root" ? store.snapshot.value.context.defaultWorktreeRoot : null
}

function shellSelectOptions(def: HostSettingDefinition) {
  const context = store.snapshot.value?.context
  const systemShell = context?.systemDefaultShell
  const systemLabel = systemShell
    ? t("settings.terminal.systemDefaultWithPath", { path: systemShell })
    : t("settings.terminal.systemDefault")
  const discovered = context?.availableShells ?? []
  const current = valueOf(def) as string | null
  const options = [
    { value: SYSTEM_SHELL_VALUE, label: systemLabel },
    ...discovered.map(shell => ({ value: shell.path, label: shell.label })),
  ]
  if (current && !discovered.some(shell => shell.path === current)) {
    options.push({ value: current, label: current })
  }
  options.push({ value: CUSTOM_SHELL_VALUE, label: t("settings.terminal.customPath") })
  return options
}

function shellSelectValue(def: HostSettingDefinition): string {
  if (customShellEditing[def.key]) return CUSTOM_SHELL_VALUE
  const current = valueOf(def) as string | null
  return current ?? SYSTEM_SHELL_VALUE
}

function saveValue(key: HostSettingKey, value: unknown): void {
  if (busy.value) return
  const parsed = hostSettingsPatchSchema.safeParse({ [key]: value })
  if (parsed.success) void store.patch(parsed.data as HostSettingsPatch)
}

function onShellSelectChange(def: HostSettingDefinition, value: string): void {
  if (busy.value) return
  customShellError[def.key] = null
  if (value === CUSTOM_SHELL_VALUE) {
    customShellEditing[def.key] = true
    customShellDraft[def.key] = (valueOf(def) as string | null) ?? ""
    return
  }
  customShellEditing[def.key] = false
  saveValue(def.key, value === SYSTEM_SHELL_VALUE ? null : value)
}

function onCustomShellInput(key: HostSettingKey, value: string): void {
  customShellDraft[key] = value
  if (customShellError[key] && (!value.trim() || hostSettingsPatchSchema.safeParse({ [key]: value.trim() }).success)) {
    customShellError[key] = null
  }
}

async function submitCustomShell(def: HostSettingDefinition): Promise<void> {
  if (busy.value) return
  const trimmed = (customShellDraft[def.key] ?? "").trim()
  const parsed = trimmed ? hostSettingsPatchSchema.safeParse({ [def.key]: trimmed }) : null
  if (!parsed?.success) {
    customShellError[def.key] = t("settings.terminal.invalidPath")
    return
  }
  customShellError[def.key] = null
  const updated = await store.patch(parsed.data as HostSettingsPatch)
  if (updated && !store.error.value) {
    customShellEditing[def.key] = false
  }
}

function cancelCustomShell(def: HostSettingDefinition): void {
  customShellEditing[def.key] = false
  customShellError[def.key] = null
}

function onCustomShellKeydown(def: HostSettingDefinition, event: KeyboardEvent): void {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault()
    void submitCustomShell(def)
  }
}

function stringListDisplay(def: HostSettingDefinition): string {
  const draft = stringListDraft[def.key]
  if (draft !== undefined) return draft
  const current = valueOf(def)
  return Array.isArray(current) ? (current as string[]).join(", ") : ""
}

function onStringListInput(key: HostSettingKey, value: string): void {
  stringListDraft[key] = value
  if (stringListError[key]) stringListError[key] = null
}

async function submitStringList(def: HostSettingDefinition): Promise<void> {
  if (busy.value) return
  const raw = stringListDisplay(def).trim()
  const items = raw ? raw.split(",").map(item => item.trim()) : []
  const parsed = hostSettingsPatchSchema.safeParse({ [def.key]: items })
  if (!parsed.success) {
    stringListError[def.key] = parsed.error.issues[0]?.message ?? "Invalid value"
    return
  }
  stringListError[def.key] = null
  const updated = await store.patch(parsed.data as HostSettingsPatch)
  if (updated && !store.error.value) delete stringListDraft[def.key]
}

function onStringListKeydown(def: HostSettingDefinition, event: KeyboardEvent): void {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault()
    void submitStringList(def)
  }
}
</script>

<template>
  <template v-for="def in rows" :key="def.key">
    <button
      v-if="def.key === firstAdvancedKey"
      type="button"
      class="ui-setting flex w-full cursor-pointer items-center gap-2 px-4 py-3 text-left text-[13px] text-ui-text-muted ui-motion hover:bg-ui-hover"
      :aria-expanded="advanced"
      :aria-controls="advancedRowIds"
      @click="advanced = !advanced"
    >
      <ChevronDown :size="15" :class="advanced ? '' : '-rotate-90'" aria-hidden="true" />
      {{ t(advancedLabelKey ?? "worktreeSettings.advanced") }}
    </button>

    <SettingsRow
      v-if="!def.advanced || advanced"
      :id="rowIdOf(def)"
      :label="t(ui(def).labelKey)"
      :label-id="ui(def).labelId"
      :description-id="ui(def).descriptionId"
    >
      <template #description>
        <template v-if="def.kind === 'enum'">
          <p v-if="ui(def).descriptionKey" class="m-0">{{ t(ui(def).descriptionKey!) }}</p>
          <p v-if="selectedOptionDescription(def)" :class="ui(def).descriptionKey ? 'mb-0 mt-1.5' : 'm-0'">
            {{ selectedOptionDescription(def) }}
          </p>
        </template>
        <template v-else-if="def.kind === 'directory'">
          {{ ui(def).descriptionKey ? t(ui(def).descriptionKey!) : "" }}
          <div v-if="directoryDisplayPath(def)" :id="ui(def).pathId" class="mt-1 break-all font-mono text-xs">
            {{ directoryDisplayPath(def) }}
          </div>
        </template>
        <template v-else>
          {{ ui(def).descriptionKey ? t(ui(def).descriptionKey!) : "" }}
        </template>
      </template>

      <template v-if="def.kind === 'boolean'">
        <UiNumberField
          v-if="attachedByParent.has(def.key)"
          :model-value="Number(valueOf(attachedByParent.get(def.key)!))"
          :min="attachedByParent.get(def.key)!.min"
          :max="attachedByParent.get(def.key)!.max"
          :unit="ui(attachedByParent.get(def.key)!).unitKey ? t(ui(attachedByParent.get(def.key)!).unitKey!) : undefined"
          :disabled="busy || !valueOf(def)"
          :aria-labelledby="ui(def).labelId"
          :aria-describedby="ui(def).descriptionId"
          @update:model-value="saveValue(attachedByParent.get(def.key)!.key, $event)"
        />
        <UiSwitch
          :model-value="Boolean(valueOf(def))"
          :disabled="busy"
          :aria-labelledby="ui(def).labelId"
          :aria-describedby="ui(def).descriptionId"
          :class="attachedByParent.has(def.key) && 'sm:ml-3'"
          @update:model-value="saveValue(def.key, $event)"
        />
      </template>

      <template v-else-if="def.kind === 'enum'">
        <div class="flex max-w-full flex-nowrap items-center gap-2">
          <UiButton
            v-if="def.resettable && store.snapshot.value && valueOf(def) !== def.defaultValue"
            type="button"
            variant="ghost"
            size="sm"
            class="shrink-0"
            :disabled="busy"
            :aria-label="ui(def).resetLabelKey ? t(ui(def).resetLabelKey!) : undefined"
            @click="saveValue(def.key, def.defaultValue)"
          >
            <RotateCcw :size="14" aria-hidden="true" />
          </UiButton>
          <UiSelect
            :model-value="String(valueOf(def))"
            :options="enumOptions(def)"
            :disabled="busy"
            :aria-labelledby="ui(def).labelId"
            :aria-describedby="ui(def).descriptionId"
            class="w-auto min-w-44"
            @update:model-value="saveValue(def.key, $event)"
          />
        </div>
      </template>

      <template v-else-if="def.kind === 'integer'">
        <UiNumberField
          :model-value="Number(valueOf(def))"
          :min="def.min"
          :max="def.max"
          :unit="ui(def).unitKey ? t(ui(def).unitKey!) : undefined"
          :disabled="busy"
          :aria-labelledby="ui(def).labelId"
          :aria-describedby="ui(def).descriptionId"
          @update:model-value="saveValue(def.key, $event)"
        />
      </template>

      <template v-else-if="def.kind === 'directory'">
        <div class="flex flex-col items-end gap-2">
          <span v-if="!showFeedback && statusText" role="status" class="text-[13px] text-ui-text-muted">{{ statusText }}</span>
          <UiButton
            v-if="!store.snapshot.value && store.error.value && !showFeedback"
            type="button"
            :disabled="store.busy.value"
            @click="store.reload()"
          >{{ t("settings.retryLoad") }}</UiButton>
          <UiButton
            type="button"
            :aria-describedby="`${ui(def).labelId} ${ui(def).descriptionId}`"
            :disabled="busy"
            @click="store.chooseDirectory(def.key)"
          >{{ t(ui(def).chooseLabelKey ?? "settings.chooseWorktreeRoot") }}</UiButton>
          <UiButton
            v-if="store.snapshot.value && valueOf(def) !== null"
            type="button"
            :disabled="busy"
            @click="saveValue(def.key, null)"
          >{{ t(ui(def).resetLabelKey ?? "settings.useDefaultWorktreeRoot") }}</UiButton>
        </div>
      </template>

      <template v-else-if="def.kind === 'string-list'">
        <div class="flex max-w-full flex-col items-end gap-1.5">
          <div class="flex max-w-full flex-wrap items-center justify-end gap-2">
            <input
              :value="stringListDisplay(def)"
              type="text"
              :name="def.key"
              class="ui-input w-56 max-w-full font-mono text-xs sm:w-64"
              autocomplete="off"
              autocorrect="off"
              autocapitalize="none"
              :spellcheck="false"
              enterkeyhint="done"
              :placeholder="t('worktreeSettings.removableArtifactsPlaceholder')"
              :disabled="busy"
              :aria-labelledby="ui(def).labelId"
              :aria-describedby="stringListError[def.key] ? `${def.key.replaceAll('.', '-')}-list-error` : ui(def).descriptionId"
              :aria-invalid="stringListError[def.key] ? 'true' : undefined"
              @input="onStringListInput(def.key, ($event.target as HTMLInputElement).value)"
              @keydown="onStringListKeydown(def, $event)"
            />
            <UiButton type="button" size="sm" :disabled="busy" @click="submitStringList(def)">
              {{ t("catalog.save") }}
            </UiButton>
          </div>
          <p v-if="stringListError[def.key]" :id="`${def.key.replaceAll('.', '-')}-list-error`" role="alert" class="m-0 max-w-full break-words text-right text-xs text-ui-danger">
            {{ stringListError[def.key] }}
          </p>
        </div>
      </template>

      <template v-else-if="def.kind === 'shell'">
        <div class="flex max-w-full flex-nowrap items-center gap-2">
          <UiButton
            v-if="def.resettable && store.snapshot.value && valueOf(def) !== null && !customShellEditing[def.key]"
            type="button"
            variant="ghost"
            size="sm"
            class="shrink-0"
            :disabled="busy"
            :aria-label="ui(def).resetLabelKey ? t(ui(def).resetLabelKey!) : undefined"
            @click="saveValue(def.key, null)"
          >
            <RotateCcw :size="14" aria-hidden="true" />
          </UiButton>
          <UiSelect
            :model-value="shellSelectValue(def)"
            :options="shellSelectOptions(def)"
            :disabled="busy"
            :aria-labelledby="ui(def).labelId"
            :aria-describedby="ui(def).descriptionId"
            class="w-auto min-w-52 max-w-72"
            @update:model-value="onShellSelectChange(def, $event)"
          />
        </div>
      </template>
    </SettingsRow>

    <SettingsRow
      v-if="def.kind === 'shell' && customShellEditing[def.key]"
      :id="`${rowIdOf(def)}-custom`"
      :label="t('settings.terminal.customPathLabel')"
      :label-id="`${def.key.replaceAll('.', '-')}-custom-label`"
      :description-id="`${def.key.replaceAll('.', '-')}-custom-description`"
    >
      <template #description>{{ t("settings.terminal.customPathDescription") }}</template>
      <div class="flex flex-col items-end gap-1.5">
        <div class="flex flex-wrap items-center justify-end gap-2">
          <input
            :value="customShellDraft[def.key] ?? ''"
            type="text"
            :name="def.key"
            class="ui-input w-64 max-w-full font-mono text-xs sm:w-72"
            autocomplete="off"
            autocorrect="off"
            autocapitalize="none"
            :spellcheck="false"
            enterkeyhint="done"
            :placeholder="store.snapshot.value?.context.systemDefaultShell ?? '/bin/zsh'"
            :disabled="busy"
            :aria-labelledby="`${def.key.replaceAll('.', '-')}-custom-label`"
            :aria-describedby="customShellError[def.key] ? `${def.key.replaceAll('.', '-')}-input-error` : `${def.key.replaceAll('.', '-')}-custom-description`"
            :aria-invalid="customShellError[def.key] ? 'true' : undefined"
            @input="onCustomShellInput(def.key, ($event.target as HTMLInputElement).value)"
            @keydown="onCustomShellKeydown(def, $event)"
          />
          <UiButton type="button" size="sm" :disabled="busy" @click="submitCustomShell(def)">
            {{ t("catalog.save") }}
          </UiButton>
          <UiButton type="button" variant="ghost" size="sm" :disabled="busy" @click="cancelCustomShell(def)">
            {{ t("catalog.cancel") }}
          </UiButton>
        </div>
        <p v-if="customShellError[def.key]" :id="`${def.key.replaceAll('.', '-')}-input-error`" role="alert" class="m-0 text-xs text-ui-danger">
          {{ customShellError[def.key] }}
        </p>
      </div>
    </SettingsRow>
  </template>

  <template v-if="showFeedback">
    <p v-if="statusText" role="status" class="m-0 px-4 pb-3 text-[13px] text-ui-text-muted">{{ statusText }}</p>
    <p v-if="store.error.value" role="alert" class="m-0 px-4 pb-3 break-words text-[13px] text-ui-danger">{{ store.error.value }}</p>
    <UiButton v-if="!store.snapshot.value && store.error.value" type="button" class="mx-4 mb-3" :disabled="store.busy.value" @click="store.reload()">
      {{ t("settings.retryLoad") }}
    </UiButton>
  </template>
</template>
