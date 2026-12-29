<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import SettingsSwitchRow from "./SettingsSwitchRow.vue"
import { useDesktopSetting } from "./useDesktopSetting.ts"

const { t } = useI18n()
const { settings } = usePlatformClient()
const { state, disabled, status, retry, requestError, save } = useDesktopSetting(() => settings.getLaunchAtStartup())
</script>

<template>
  <SettingsSwitchRow
    id="launch-at-startup"
    :label="t('settings.launchAtStartup')"
    :description="t(state?.available === false ? 'settings.launchAtStartupUnavailable' : 'settings.launchAtStartupDescription')"
    :model-value="state?.enabled ?? false"
    :disabled="disabled || !state?.available"
    :status
    :retry
    @update:model-value="enabled => save(() => settings.setLaunchAtStartup(enabled))"
  />
  <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
</template>
