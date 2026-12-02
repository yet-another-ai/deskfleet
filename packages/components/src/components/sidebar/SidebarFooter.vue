<script setup lang="ts">
import { Settings } from "@lucide/vue"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useRouter } from "vue-router"
import UiButton from "../common/UiButton.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import AccountFooter from "./AccountFooter.vue"
import ArchivedSessionsButton from "./ArchivedSessionsButton.vue"

const { t } = useI18n()
const router = useRouter()
const account = useAccountSession()
const initial = computed(() => t("catalog.local").charAt(0).toUpperCase())
</script>

<template>
  <AccountFooter v-if="account">
    <ArchivedSessionsButton />
  </AccountFooter>
  <footer v-else class="flex min-h-12 shrink-0 items-center gap-1 border-t border-ui-border px-2 py-1">
    <div class="flex min-w-0 flex-1 items-center gap-2 px-1">
      <span
        class="ui-avatar h-6 w-6 rounded-md"
        aria-hidden="true"
      >
        {{ initial }}
      </span>
      <span class="truncate">{{ t("catalog.local") }}</span>
    </div>
    <ArchivedSessionsButton />
    <UiButton variant="ghost" size="icon" :label="t('nav.settings')" @click="router.push({ name: 'settings' })"><Settings :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
  </footer>
</template>
