<script setup lang="ts">
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import SettingsSwitchRow from "./SettingsSwitchRow.vue"
import { useDesktopSetting } from "./useDesktopSetting.ts"

const { t } = useI18n()
const client = usePlatformClient()
// Linux capture cannot exclude Electron covers.
const visible = computed(() => client.platform === "darwin" || client.platform === "win32")
const { state, disabled, status, retry, requestError, save } = useDesktopSetting(() => visible.value ? client.settings.getPrivacyScreen?.() : undefined)
</script>

<template>
  <template v-if="visible">
    <SettingsSwitchRow
      id="privacy-screen"
      name="privacy-screen"
      :label="t('settings.privacyScreen')"
      :description="t('settings.privacyScreenDescription')"
      :model-value="state?.enabled ?? false"
      :disabled
      :status
      :retry
      @update:model-value="enabled => save(() => client.settings.setPrivacyScreen?.(enabled))"
    />
    <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
  </template>
</template>
