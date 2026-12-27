<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"

import { computed, onMounted, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { PrivacyScreenState } from "@deskfleet/client/settings"
import SettingsRow from "./SettingsRow.vue"

const platformClient = usePlatformClient()
/** Linux capture cannot exclude Electron covers; hide until compositor exclusion exists. */
const visible = computed(() => platformClient.platform === "darwin" || platformClient.platform === "win32")

const { t } = useI18n()
const state = ref<PrivacyScreenState | null>(null)
const loading = ref(true)
const saving = ref(false)
const requestError = ref<string | null>(null)
const busy = computed(() => loading.value || saving.value)

async function load() {
  if (!visible.value || !platformClient.settings.getPrivacyScreen) return
  loading.value = true
  requestError.value = null
  try {
    state.value = await platformClient.settings.getPrivacyScreen()
  } catch (error) {
    requestError.value = error instanceof Error ? error.message : String(error)
  } finally { loading.value = false }
}

async function setEnabled(enabled: boolean) {
  if (!platformClient.settings.setPrivacyScreen) return
  saving.value = true
  requestError.value = null
  try {
    state.value = await platformClient.settings.setPrivacyScreen(enabled)
  } catch (error) {
    requestError.value = error instanceof Error ? error.message : String(error)
  } finally { saving.value = false }
}

onMounted(load)
</script>

<template>
  <template v-if="visible">
    <SettingsRow :label="t('settings.privacyScreen')" label-id="privacy-screen-label" description-id="privacy-screen-description">
      <template #description>{{ t("settings.privacyScreenDescription") }}</template>
      <span v-if="busy" role="status" class="text-[13px] text-ui-text-muted">{{ loading ? t("settings.loading") : t("catalog.saving") }}</span>
      <UiButton v-if="!state && requestError" type="button" :disabled="busy" @click="load">{{ t("settings.retryLoad") }}</UiButton>
      <UiSwitch
        aria-labelledby="privacy-screen-label"
        aria-describedby="privacy-screen-description"
        name="privacy-screen"
        :model-value="state?.enabled ?? false"
        :disabled="busy || !state"
        class="ml-2 disabled:cursor-default"
        @update:model-value="setEnabled"
      />
    </SettingsRow>
    <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
  </template>
</template>
