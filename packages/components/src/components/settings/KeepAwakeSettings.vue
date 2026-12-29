<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import SettingsSwitchRow from "./SettingsSwitchRow.vue"
import { useDesktopSetting } from "./useDesktopSetting.ts"

const { t } = useI18n()
const { settings } = usePlatformClient()
const { state, disabled, status, retry, requestError, save } = useDesktopSetting(() => settings.getKeepAwake())
</script>

<template>
  <SettingsSwitchRow
    id="keep-awake-agent"
    :label="t('settings.keepAwakeAgent')"
    :description="t('settings.keepAwakeAgentDescription')"
    :model-value="state?.agent ?? false"
    :disabled
    :status
    :retry
    @update:model-value="agent => save(() => settings.setKeepAwake({ agent }))"
  />
  <SettingsSwitchRow
    id="keep-awake-remote-control"
    :label="t('settings.keepAwakeRemoteControl')"
    :description="t('settings.keepAwakeRemoteControlDescription')"
    :model-value="state?.remoteControl ?? false"
    :disabled
    @update:model-value="remoteControl => save(() => settings.setKeepAwake({ remoteControl }))"
  />
  <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
</template>
