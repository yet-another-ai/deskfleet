<script setup lang="ts">
import { Settings } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import UiButton from "../common/UiButton.vue"
import BillingEntry from "./BillingEntry.vue"
import AccountMenu from "./AccountMenu.vue"

const { t } = useI18n()
const session = useAccountSession()!
const client = usePlatformClient()
</script>

<template>
  <BillingEntry v-if="session.team.value && !client.mobile" />
  <footer class="flex min-h-13 shrink-0 items-center gap-1 border-t border-ui-border px-2 py-1">
    <AccountMenu />
    <slot />
    <UiButton variant="ghost" size="icon" :label="t('nav.settings')" @click="session.openSettings('preferences')"><Settings :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
  </footer>
</template>
