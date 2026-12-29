<script setup lang="ts">
import { RotateCcw } from "@lucide/vue"
import { computed, ref } from "vue"
import UiButton from "../common/UiButton.vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import SettingsSwitchRow from "./SettingsSwitchRow.vue"
import { useDesktopSetting } from "./useDesktopSetting.ts"

const { t } = useI18n()
const client = usePlatformClient()
const visible = computed(() => client.platform === "linux" && Boolean(client.settings.getLinuxKeyring))
const { state, disabled, status, retry, requestError, save } = useDesktopSetting(() => visible.value ? client.settings.getLinuxKeyring?.() : undefined)

const restarting = ref(false)
const keyringStatus = computed(() => {
  if (status.value && !restarting.value) return status.value
  if (state.value?.overriddenExternally) return t("settings.linuxKeyringOverridden")
  if (state.value?.restartRequired) return t("settings.linuxKeyringRestartRequired")
})

async function restartApplication() {
  restarting.value = true
  await save(async () => {
    await client.application?.restart?.()
    return state.value!
  })
  restarting.value = false
}
</script>

<template>
  <template v-if="visible">
    <SettingsSwitchRow
      id="linux-keyring"
      :label="t('settings.linuxKeyring')"
      :description="t('settings.linuxKeyringDescription')"
      :model-value="state?.useSystemKeyring ?? true"
      :disabled="disabled || !!state?.overriddenExternally"
      :status="keyringStatus"
      :retry
      @update:model-value="enabled => save(() => client.settings.setLinuxKeyring?.(enabled))"
    >
      <UiButton v-if="!state?.overriddenExternally && state?.restartRequired && client.application?.restart" type="button" :disabled @click="restartApplication">
        <RotateCcw :size="14" aria-hidden="true" />{{ t("common.restartDeskFleet") }}
      </UiButton>
    </SettingsSwitchRow>
    <p v-if="requestError" role="alert" class="m-0 -mt-1 break-words px-4 pb-3 text-[13px] text-ui-danger">{{ requestError }}</p>
  </template>
</template>
