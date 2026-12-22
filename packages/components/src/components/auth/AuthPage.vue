<script setup lang="ts">
import { useAsyncState, useEventListener } from "@vueuse/core"
import { useI18n } from "vue-i18n"
import { accountAuthentication } from "@deskfleet/client/account-security"
import type { HttpCentralClient } from "@deskfleet/client/http-central"
import { captureMarketingSearchParams, readMarketingAttribution, readStoredTelemetryConsent } from "@deskfleet/client/marketing-attribution"
import { withCentralRequestTrigger } from "@deskfleet/client/reporting-central"
import { failureMessage } from "../../composables/useRecentAuthentication.ts"
import { useErrorReportingUser } from "../../composables/useErrorReportingUser.ts"
import { setSiteTelemetryEnabled, userTelemetryConsent } from "../../services/analytics.ts"
import UiButton from "../common/UiButton.vue"
import AccountSecurity from "./AccountSecurity.vue"
import AuthLayout from "./AuthLayout.vue"
import DesktopApproval from "./DesktopApproval.vue"
import GithubAppAuthorization from "./GithubAppAuthorization.vue"
import EmailChangeConfirm from "./EmailChangeConfirm.vue"
import EmailLinkForm from "./EmailLinkForm.vue"
import SetPasswordForm from "./SetPasswordForm.vue"
import SignInForm from "./SignInForm.vue"

/** Routes the Web `/auth/*` pages. Each page that needs an account signs in first and then resumes. */
const props = defineProps<{ api: HttpCentralClient }>()
const { t } = useI18n()
const account = accountAuthentication(props.api)
const backgroundAccount = accountAuthentication(withCentralRequestTrigger(props.api, "background"))
const route = location.pathname.replace(/\/$/, "")
const attempt = new URLSearchParams(location.search).get("attempt") ?? undefined
const authClient = new URLSearchParams(location.search).get("client") === "cli" ? "cli" : "desktop"
// Mailed tokens travel in the fragment so they never reach server logs; drop them from history.
const fragmentToken = new URLSearchParams(location.hash.slice(1)).get("token") ?? undefined
const token = fragmentToken ?? (route === "/auth/email/verify" ? sessionStorage.getItem("deskfleet-email-verify-token") ?? undefined : undefined)
if (route === "/auth/email/verify") sessionStorage.removeItem("deskfleet-email-verify-token")
const githubError = new URLSearchParams(location.search).get("githubError") ?? undefined
const googleError = new URLSearchParams(location.search).get("googleError") ?? undefined
const returnUrl = new URL(location.href)
returnUrl.searchParams.delete("githubError")
returnUrl.searchParams.delete("googleError")
captureMarketingSearchParams(returnUrl.search, userTelemetryConsent.value)
const returnTo = route === "/auth/login" ? `/${returnUrl.search}` : returnUrl.pathname + returnUrl.search
if (token) history.replaceState(null, "", location.pathname + location.search)
if (githubError || googleError) history.replaceState(null, "", returnUrl.pathname + returnUrl.search + (token ? "" : returnUrl.hash))
const TELEMETRY_SYNC_NAVIGATION_TIMEOUT_MS = 1_000
function syncAuthTelemetryConsent(telemetryEnabled: boolean | undefined): Promise<void> | undefined {
  if (!telemetryEnabled) return undefined
  if (userTelemetryConsent.value) {
    return backgroundAccount.updateTelemetryConsent({
      consented: true,
      attribution: readMarketingAttribution(true),
    }).catch(() => {})
  }
  if (readStoredTelemetryConsent() === "declined") {
    return backgroundAccount.updateTelemetryConsent({ consented: false }).catch(() => {})
  }
  return undefined
}
async function awaitBeforeNavigation(pending: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      pending,
      new Promise<void>(resolve => { timer = setTimeout(resolve, TELEMETRY_SYNC_NAVIGATION_TIMEOUT_MS) }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}
const { state, isLoading, error, executeImmediate: reload } = useAsyncState(async () => {
  const [config, status] = await Promise.all([account.config(), props.api.status()])
  setSiteTelemetryEnabled(Boolean(config.telemetryEnabled))
  if (status.user) void syncAuthTelemetryConsent(config.telemetryEnabled)
  return { config, user: status.user }
}, undefined, { resetOnExecute: false })
useErrorReportingUser(() => state.value?.user)
// Registration and recovery open in another tab during desktop approval; returning here picks up that sign-in.
useEventListener(window, "focus", () => { if (["/auth/desktop", "/auth/github-app"].includes(route) && !state.value?.user) void reload() })

const signedInPages: Record<string, { title: string; description?: string; newTab?: boolean }> = {
  "/auth/desktop": authClient === "cli"
    ? { title: "auth.cliSignInTitle", description: "auth.cliSignInDescription", newTab: true }
    : { title: "auth.desktopSignInTitle", description: "auth.desktopSignInDescription", newTab: true },
  "/auth/github-app": { title: "auth.signInTitle", description: "githubSettings.signInDescription", newTab: true },
  "/auth/account": { title: "auth.signInTitle", description: "auth.accountSignInDescription" },
  "/auth/email/verify": { title: "auth.signInTitle", description: "auth.emailSignInDescription" },
}
const signIn = signedInPages[route] ?? { title: "auth.signInTitle" }
async function signedIn(): Promise<void> {
  const sync = syncAuthTelemetryConsent(state.value?.config.telemetryEnabled)
  if (route in signedInPages) { state.value = undefined; void reload() }
  else {
    if (sync) await awaitBeforeNavigation(sync)
    location.assign("/")
  }
}
async function signOut(): Promise<void> { await props.api.logout(); state.value = undefined; await reload() }
</script>

<template>
  <AuthLayout v-if="isLoading && !state" :title="t('auth.loading')" />
  <AuthLayout v-else-if="!state || (error && state.user)" :title="t('auth.unavailable')">
    <p role="alert" class="m-0 mb-4 break-words text-sm text-ui-danger">{{ failureMessage(error) }}</p>
    <UiButton class="h-9 w-full text-sm" @click="reload()">{{ t("auth.retry") }}</UiButton>
  </AuthLayout>
  <EmailLinkForm v-else-if="route === '/auth/register' || route === '/auth/recovery'" :account="account" :purpose="route === '/auth/register' ? 'register' : 'recovery'" :config="state.config" />
  <SetPasswordForm v-else-if="route === '/auth/verify' || route === '/auth/recovery/complete'" :account="account" :purpose="route === '/auth/verify' ? 'verify' : 'reset'" :token="token" />
  <SignInForm
    v-else-if="!state.user || !(route in signedInPages)"
    :show-demo="!state.user && (route === '/auth/login' || route === '/auth/desktop')"
    :account="account"
    :title="t(signIn.title)"
    :description="signIn.description && t(signIn.description)"
    :registration-enabled="state.config.registrationEnabled"
    :config="state.config"
    :return-to="returnTo"
    :email-verification-token="route === '/auth/email/verify' ? token : undefined"
    :github-error="githubError"
    :google-error="googleError"
    :new-tab="signIn.newTab"
    :on-signed-in="signedIn"
  />
  <DesktopApproval v-else-if="route === '/auth/desktop'" :account="account" :user="state.user" :attempt="attempt" :client="authClient" :sign-out="signOut" />
  <GithubAppAuthorization v-else-if="route === '/auth/github-app'" :api="api" :user="state.user" :sign-out="signOut" />
  <EmailChangeConfirm v-else-if="route === '/auth/email/verify'" :account="account" :user="state.user" :token="token" />
  <AccountSecurity v-else :account="account" :user="state.user" />
</template>
