<script setup lang="ts">
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"

import { computed, onMounted, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { KeepAwakePatch, KeepAwakeState } from "@deskfleet/client/settings"
import SettingsRow from "./SettingsRow.vue"

const platformClient = usePlatformClient()

const { t } = useI18n()
const state = ref<KeepAwakeState | null>(null)
const loading = ref(true)
const saving = ref(false)
const requestError = ref<string | null>(null)
const busy = computed(() => loading.value || saving.value)

async function load() {
  loading.value = true
  requestError.value = null
  try {
    state.value = await platformClient.settings.getKeepAwake()
  } catch (error) {
    requestError.value = error instanceof Error ? error.message : String(error)
  } finally { loading.value = false }
}

async function update(patch: KeepAwakePatch) {
  saving.value = true
  requestError.value = null
  try {
    state.value = await platformClient.settings.setKeepAwake(patch)
  } catch (error) {
    requestError.value = error instanceof Error ? error.message : String(error)
  } finally { saving.value = false }
}

onMounted(load)
</script>

<template>
  <SettingsRow
    :label="t('settings.keepAwakeAgent')"
    label-id="keep-awake-agent-label"
    description-id="keep-awake-agent-description"
  >
    <template #description>{{ t("settings.keepAwakeAgentDescription") }}</template>
    <span v-if="busy" role="status" class="text-[13px] text-ui-text-muted">{{ loading ? t("settings.loading") : t("catalog.saving") }}</span>
    <UiButton v-if="!state && requestError" type="button" :disabled="busy" @click="load">{{ t("settings.retryLoad") }}</UiButton>
    <UiSwitch
      aria-labelledby="keep-awake-agent-label"
      aria-describedby="keep-awake-agent-description"
      :model-value="state?.agent ?? false"
      :disabled="busy || !state"
      class="ml-2 disabled:cursor-default"
      @update:model-value="agent => update({ agent })"
    />
  </SettingsRow>
  <SettingsRow
    :label="t('settings.keepAwakeRemoteControl')"
    label-id="keep-awake-remote-control-label"
    description-id="keep-awake-remote-control-description"
  >
    <template #description>{{ t("settings.keepAwakeRemoteControlDescription") }}</template>
    <UiSwitch
      aria-labelledby="keep-awake-remote-control-label"
      aria-describedby="keep-awake-remote-control-description"
      :model-value="state?.remoteControl ?? false"
      :disabled="busy || !state"
      class="ml-2 disabled:cursor-default"
      @update:model-value="remoteControl => update({ remoteControl })"
    />
  </SettingsRow>
  <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
</template>
