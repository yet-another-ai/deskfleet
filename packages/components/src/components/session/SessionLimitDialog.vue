<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/account-session-context.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import UiButton from "../common/UiButton.vue"
import UiDialog from "../common/UiDialog.vue"

const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()
const account = useAccountSession()
const client = usePlatformClient()
function upgrade(close: () => void): void {
  close()
  account?.openSettings("plans")
}
</script>

<template>
  <UiDialog v-slot="{ close }" :title="t('errors.active_session_limit.title')" class="w-[24rem]" @close="emit('close')">
    <p class="m-0 text-sm leading-relaxed text-ui-text-muted">{{ t(client.mobile ? 'errors.active_session_limit.mobileDescription' : 'errors.active_session_limit.description') }}</p>
    <div class="ui-dialog-actions">
      <UiButton type="button" @click="close">{{ t('catalog.cancel') }}</UiButton>
      <UiButton v-if="account && !client.mobile" variant="primary" type="button" data-upgrade-plan @click="upgrade(close)">{{ t('billing.upgradePlan') }}</UiButton>
    </div>
  </UiDialog>
</template>
