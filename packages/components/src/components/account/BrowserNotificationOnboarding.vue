<script setup lang="ts">
import { Bell } from "@lucide/vue"
import { ref } from "vue"
import { useI18n } from "vue-i18n"
import { requestBrowserNotificationPermission } from "@deskfleet/client/browser-notifications"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import OnboardingCard from "./OnboardingCard.vue"
import BrandLogo from "../common/BrandLogo.vue"
import UiButton from "../common/UiButton.vue"
import UiScrollArea from "../common/UiScrollArea.vue"

defineProps<{ siteName: string; showDemo: boolean }>()
const emit = defineEmits<{ complete: [] }>()
const client = usePlatformClient()
const { t } = useI18n()
const pending = ref(false)
const error = ref<string>()

async function enable(): Promise<void> {
  if (pending.value) return
  pending.value = true
  error.value = undefined
  try {
    // Keep the browser request in the click's user activation, before any other await.
    if (client.settings.requestNotificationPermission) {
      await client.settings.requestNotificationPermission()
    } else {
      await requestBrowserNotificationPermission()
    }
    emit("complete")
  } catch (reason) { error.value = reason instanceof Error ? reason.message : String(reason) }
  finally { pending.value = false }
}
</script>

<template>
  <div class="flex h-12 shrink-0 items-center gap-2 px-5 text-[13px] font-medium">
    <BrandLogo :size="24" decorative />{{ siteName }}
  </div>
  <UiScrollArea as="main" class="min-h-0 flex-1" content-class="flex min-h-full flex-col p-4 sm:p-8">
    <OnboardingCard :demo="showDemo">
      <aside v-if="!showDemo" class="flex flex-col gap-6 border-b border-ui-border bg-ui-sidebar p-7 md:border-b-0 md:border-r md:p-9">
        <div>
          <BrandLogo :size="52" class="mb-5" />
          <p class="m-0 text-2xl font-semibold tracking-tight">{{ t("welcome.title") }}</p>
          <p class="m-0 mt-3 max-w-xs text-sm leading-relaxed text-ui-text-muted">{{ t("welcome.notificationsDescription") }}</p>
        </div>
      </aside>
      <section :class="!showDemo && 'flex min-w-0 flex-col justify-center p-7 md:min-h-110 md:p-9'">
        <Bell :size="30" :stroke-width="1.5" class="mb-5 text-ui-text-muted" aria-hidden="true" />
        <h1 class="m-0 text-xl font-semibold">{{ t("welcome.notificationsTitle") }}</h1>
        <p class="m-0 mt-3 text-sm leading-relaxed text-ui-text-muted">{{ t(client.mobile ? "welcome.mobileNotificationsDetails" : "welcome.notificationsDetails") }}</p>
        <p v-if="error" role="alert" class="m-0 mt-4 break-words text-sm text-ui-danger">{{ error }}</p>
        <div class="mt-6 flex flex-wrap gap-2">
          <UiButton variant="primary" :disabled="pending" @click="enable">{{ t("settings.enableBrowserNotifications") }}</UiButton>
          <UiButton :disabled="pending" @click="emit('complete')">{{ t("welcome.skip") }}</UiButton>
        </div>
      </section>
    </OnboardingCard>
  </UiScrollArea>
</template>
