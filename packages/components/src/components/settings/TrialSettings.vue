<script setup lang="ts">
import { useAsyncState } from "@vueuse/core"
import { computed, ref, useId } from "vue"
import { useI18n } from "vue-i18n"
import type { SiteAdministrationApi } from "@deskfleet/client/central"
import { failureMessage, type RecentAuthentication } from "../../composables/useRecentAuthentication.ts"
import UiButton from "../common/UiButton.vue"
import SettingsRow from "./SettingsRow.vue"

const MAX_TRIAL_DAYS = 730

const props = defineProps<{
  api: Pick<SiteAdministrationApi, "trialSettings" | "updateTrialSettings">
  confirmed: RecentAuthentication["confirmed"]
}>()
const { t } = useI18n()
const id = useId()
const heading = `${id}-heading`
const inputRef = ref<HTMLInputElement>()
const { state: form, isLoading, error, executeImmediate: load } = useAsyncState(async () => {
  const settings = await props.api.trialSettings()
  return { trialDays: settings.trialDays, draft: String(settings.trialDays) }
}, undefined, { shallow: false })
const touched = ref(false)
const submitted = ref(false)
const parsed = computed(() => {
  if (!form.value) return undefined
  const value = form.value.draft.trim()
  if (!/^\d+$/.test(value)) return undefined
  const days = Number(value)
  if (!Number.isSafeInteger(days) || days < 0 || days > MAX_TRIAL_DAYS) return undefined
  return days
})
const showInvalid = computed(() => (touched.value || submitted.value) && parsed.value === undefined)
const changed = computed(() => parsed.value !== undefined && form.value !== undefined && parsed.value !== form.value.trialDays)
const saving = ref(false)
const saved = ref(false)
const saveError = ref<string>()
function onInput(): void {
  saved.value = false
  saveError.value = undefined
  if (parsed.value !== undefined) submitted.value = false
}
async function save(): Promise<void> {
  if (saving.value || !form.value) return
  submitted.value = true
  if (parsed.value === undefined) {
    inputRef.value?.focus()
    return
  }
  if (!changed.value) return
  saving.value = true
  saved.value = false
  saveError.value = undefined
  try {
    const result = await props.confirmed(() => props.api.updateTrialSettings({ trialDays: parsed.value! }))
    form.value = { trialDays: result.trialDays, draft: String(result.trialDays) }
    touched.value = false
    submitted.value = false
    saved.value = true
  } catch (reason) {
    saveError.value = failureMessage(reason)
  } finally {
    saving.value = false
  }
}
</script>

<template>
  <section class="mt-8" :aria-labelledby="heading">
    <h2 :id="heading" class="m-0 text-base font-semibold">{{ t("trialSettings.title") }}</h2>
    <p :id="`${id}-hint`" class="m-0 mt-1 mb-4 text-[13px] text-ui-text-muted">{{ t("trialSettings.description") }}</p>
    <p v-if="isLoading" role="status" class="text-sm text-ui-text-muted">{{ t("welcome.loading") }}</p>
    <div v-else-if="error">
      <p role="alert" class="text-sm text-ui-danger">{{ failureMessage(error) }}</p>
      <UiButton type="button" @click="load()">{{ t("welcome.retry") }}</UiButton>
    </div>
    <form v-else-if="form" :aria-labelledby="heading" novalidate class="flex flex-col gap-4" @submit.prevent="save">
      <div class="ui-card">
        <SettingsRow :label="t('trialSettings.trialDays')" :label-id="`${id}-label`">
          <input
            ref="inputRef"
            v-model="form.draft"
            class="ui-input w-44 text-end tabular-nums"
            type="text"
            inputmode="numeric"
            pattern="[0-9]*"
            name="trialDays"
            :aria-labelledby="`${id}-label`"
            :aria-invalid="showInvalid ? 'true' : 'false'"
            :aria-describedby="showInvalid ? `${id}-error` : `${id}-hint`"
            :disabled="saving"
            @input="onInput"
            @blur="touched = true"
          />
        </SettingsRow>
      </div>
      <p v-if="showInvalid" :id="`${id}-error`" role="alert" class="m-0 text-sm text-ui-danger">{{ t("trialSettings.invalid") }}</p>
      <p v-else-if="saveError" role="alert" class="m-0 text-sm text-ui-danger">{{ saveError }}</p>
      <p v-else-if="saved && !changed" role="status" class="m-0 text-sm text-ui-text-muted">{{ t("trialSettings.saved") }}</p>
      <UiButton type="submit" variant="primary" class="self-start" :disabled="saving || (parsed !== undefined && !changed)">{{ t(saving ? "catalog.saving" : "trialSettings.save") }}</UiButton>
    </form>
  </section>
</template>
