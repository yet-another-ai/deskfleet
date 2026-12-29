<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import SettingsSwitchRow from "./SettingsSwitchRow.vue"
import { useDesktopSetting } from "./useDesktopSetting.ts"

const { t } = useI18n()
const { settings } = usePlatformClient()
const { state, disabled, status, retry, requestError, save } = useDesktopSetting(() => settings.getAutoDownloadUpdates())
</script>

<template>
  <SettingsSwitchRow
    id="auto-download-updates"
    :label="t('settings.autoDownloadUpdates')"
    :description="t('settings.autoDownloadUpdatesDescription')"
    :model-value="state?.enabled ?? true"
    :disabled
    :status
    :retry
    @update:model-value="enabled => save(() => settings.setAutoDownloadUpdates(enabled))"
  />
  <SettingsSwitchRow
    v-if="state?.enabled"
    id="pause-updates-on-metered"
    :label="t('settings.pauseUpdatesOnMetered')"
    :description="t(state.installSource === 'google_play' ? 'settings.pauseUpdatesOnMeteredPlayDescription' : 'settings.pauseUpdatesOnMeteredDescription')"
    :model-value="state.pauseOnMetered"
    :disabled
    @update:model-value="enabled => save(() => settings.setPauseUpdatesOnMetered(enabled))"
  />
  <SettingsSwitchRow
    v-if="state?.enabled && state.installOnQuit !== undefined"
    id="install-updates-on-quit"
    :label="t('settings.installUpdatesOnQuit')"
    :description="t('settings.installUpdatesOnQuitDescription')"
    :model-value="state.installOnQuit"
    :disabled
    @update:model-value="enabled => save(() => settings.setInstallUpdatesOnQuit?.(enabled))"
  />
  <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
</template>
