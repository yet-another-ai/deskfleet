<script setup lang="ts">
import { Link2Off, MonitorSmartphone, Terminal } from "@lucide/vue"
import { computed, ref } from "vue"
import { useI18n } from "vue-i18n"
import type { AccountAuthentication } from "@deskfleet/client/account-security"
import type { AccountUser } from "@deskfleet/client/central"
import { readMarketingAttribution } from "@deskfleet/client/marketing-attribution"
import { failureMessage, useRecentAuthentication } from "../../composables/useRecentAuthentication.ts"
import { userTelemetryConsent } from "../../services/analytics.ts"
import UiButton from "../common/UiButton.vue"
import UserAvatar from "../common/UserAvatar.vue"
import AuthLayout from "./AuthLayout.vue"
import ReauthDialog from "./ReauthDialog.vue"

/** The system browser approves the desktop app or CLI one-use login attempt for the signed-in account. */
const props = defineProps<{ account: AccountAuthentication; user: AccountUser; attempt?: string; client?: "desktop" | "cli"; signOut(): Promise<void> }>()
const { t } = useI18n()
const isCli = computed(() => props.client === "cli")
const recent = useRecentAuthentication()
const pending = ref(false)
const error = ref<string>()
const completedReturnTo = ref<string>()
// Safari may block custom-scheme navigation after async work, so keep a real
// user-gesture link as the fallback; iOS and Android still return in one tap.
const customScheme = computed(() => {
  const value = completedReturnTo.value
  return !!value && !/^https?:/i.test(value)
})

async function run(action: () => Promise<void>): Promise<void> {
  if (pending.value) return
  pending.value = true
  error.value = undefined
  try { await action() } catch (reason) { error.value = failureMessage(reason) }
  finally { pending.value = false }
}
function approve(): void {
  if (completedReturnTo.value) {
    location.assign(completedReturnTo.value)
    return
  }
  void run(async () => {
    const telemetryConsent = userTelemetryConsent.value
      ? { consented: true, attribution: readMarketingAttribution(true) }
      : undefined
    const { returnTo } = await recent.confirmed(() => props.account.completeDesktop(props.attempt!, telemetryConsent))
    completedReturnTo.value = returnTo
    location.assign(returnTo)
  })
}
</script>

<template>
  <AuthLayout v-if="!attempt" :icon="Link2Off" :title="t('auth.linkInvalid')" :description="t(isCli ? 'auth.cliAttemptMissing' : 'auth.desktopAttemptMissing')" />
  <AuthLayout v-else :icon="isCli ? Terminal : MonitorSmartphone" :title="t(isCli ? 'auth.cliTitle' : 'auth.desktopTitle')" :description="t(isCli ? 'auth.cliDescription' : 'auth.desktopDescription')">
    <form class="flex flex-col gap-4" @submit.prevent="approve">
      <div class="flex items-center gap-3 rounded-lg border border-ui-border bg-ui-sidebar px-3 py-2.5">
        <UserAvatar :name="user.name" :email="user.email" :size="32" class="text-[13px]" />
        <div class="min-w-0">
          <div class="truncate text-sm font-medium">{{ user.name }}</div>
          <div class="truncate text-[13px] text-ui-text-muted">{{ user.email }}</div>
        </div>
      </div>
      <p v-if="error" role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p>
      <a v-if="customScheme" :href="completedReturnTo" class="ui-button-primary h-9 w-full text-sm no-underline">{{ t("auth.openDesktop") }}</a>
      <p v-if="customScheme" class="m-0 text-center text-[13px] text-ui-text-muted">{{ t("auth.openDesktopHint") }}</p>
      <UiButton v-else type="submit" variant="primary" class="h-9 text-sm" :loading="pending">{{ t(isCli ? "auth.continueCli" : "auth.continueDesktop") }}</UiButton>
      <UiButton variant="ghost" class="h-9 text-sm" :disabled="pending" @click="run(signOut)">{{ t("auth.differentAccount") }}</UiButton>
    </form>
  </AuthLayout>
  <ReauthDialog v-if="recent.prompting.value" :reauthenticate="account.reauthenticate" :send-email-code="account.sendEmailCode" :verify-email-code="account.verifyEmailCode" :authentication-methods="account.authenticationMethods" @settle="recent.settle" />
</template>
