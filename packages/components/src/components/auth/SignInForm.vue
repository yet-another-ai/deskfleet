<script setup lang="ts">
import { useSpring } from "../../composables/useSpring.ts"
import { KeyRound } from "@lucide/vue"
import githubIcon from "@lobehub/icons-static-svg/icons/github.svg?url"
import { computed, ref, useId, useTemplateRef } from "vue"
import { useI18n } from "vue-i18n"
import type { AccountAuthentication, AuthConfig } from "@deskfleet/client/account-security"
import { HttpError } from "@deskfleet/client/http-central"
import { passkeysAvailable } from "@deskfleet/client/passkeys"
import { useAuthCaptcha } from "../../composables/useAuthCaptcha.ts"
import { failureMessage } from "../../composables/useRecentAuthentication.ts"
import { setUserTelemetryConsent, trackEvent, userTelemetryConsent } from "../../services/analytics.ts"
// Official sign-in mark: https://developers.google.com/identity/branding-guidelines
import googleIcon from "../../assets/google.png"
import UiButton from "../common/UiButton.vue"
import UiCheckbox from "../common/UiCheckbox.vue"
import UiField from "../common/UiField.vue"
import AuthLayout from "./AuthLayout.vue"

/** Account sign-in. Desktop approval opens the other steps in a new tab. */
const props = defineProps<{ account: AccountAuthentication; title: string; description?: string; showDemo?: boolean; registrationEnabled: boolean; newTab?: boolean; config: AuthConfig; returnTo: string; githubError?: string; googleError?: string; emailVerificationToken?: string; onSignedIn: () => Promise<void> | void }>()
const { t } = useI18n()
const { required: captchaRequired, checking: checkingCaptcha, proof: captchaProof, failure: captchaFailure } = useAuthCaptcha(props.account, () => props.config.captchaEnabled)
const email = ref("")
const password = ref("")
type OAuthProvider = "github" | "google"
const pending = ref<"password" | "passkey" | OAuthProvider>()
const oauthErrors: Record<string, string> = { failed: "Failed", registration_disabled: "RegistrationDisabled", terms_required: "TermsRequired", email_conflict: "EmailConflict" }
const callbackProvider = props.googleError ? "google" : "github"
const callbackError = props.googleError ?? props.githubError
const error = ref<string | undefined>(callbackError ? t(`auth.${callbackProvider}${oauthErrors[callbackError] ?? "Failed"}`) : undefined)
const acceptedTerms = ref(false)
const termsAttempted = ref<OAuthProvider>()
const termsMotion = useSpring(0, { duration: 0.3, bounce: 0.6 })
const termsRequired = computed(() => !!(props.config.termsOfServiceUrl || props.config.privacyTermsUrl))
const githubIconStyle = { maskImage: `url("${githubIcon}")` }
const id = useId()
const emailInput = useTemplateRef("email")
const target = props.newTab ? "_blank" : undefined

/** Prefer localized credential failures; keep other API text unless it is an unexpected server fault. */
function signInFailure(reason: unknown): string | undefined {
  if (reason instanceof HttpError) {
    if (reason.code === "invalid_credentials") return t("auth.invalidCredentials")
    if (reason.status >= 500) return t("auth.signInFailed")
  }
  return captchaFailure(reason) ?? failureMessage(reason)
}
async function run(method: "password" | "passkey", action: () => Promise<void>): Promise<void> {
  if (pending.value) return
  pending.value = method
  error.value = undefined
  try {
    await action()
    trackEvent("account_signed_in", { method })
    password.value = ""
    await props.onSignedIn()
  } catch (reason) {
    error.value = signInFailure(reason)
    pending.value = undefined
  }
}
function submit(): void {
  void run("password", async () => props.account.login(email.value, password.value, await captchaProof("login")))
}
function passkey(): void {
  // The server looks up Passkeys by account, so the address comes first.
  if (!emailInput.value?.reportValidity()) return
  void run("passkey", async () => props.account.loginWithPasskey(email.value, await captchaProof("passkey")))
}
async function oauth(provider: OAuthProvider): Promise<void> {
  if (pending.value) return
  if (termsRequired.value && !acceptedTerms.value) {
    termsAttempted.value = provider
    termsMotion.setVelocity(termsMotion.velocity.value - 140)
    return
  }
  pending.value = provider
  error.value = undefined
  try {
    if (props.emailVerificationToken) sessionStorage.setItem("deskfleet-email-verify-token", props.emailVerificationToken)
    const start = provider === "github" ? props.account.startGithub : props.account.startGoogle
    const { authorizationUrl } = await start(props.returnTo, acceptedTerms.value, await captchaProof(provider))
    location.assign(authorizationUrl)
  } catch (reason) { sessionStorage.removeItem("deskfleet-email-verify-token"); error.value = signInFailure(reason); pending.value = undefined }
}
</script>

<template>
  <AuthLayout :title="title" :description="description" :show-demo="showDemo">
    <form class="flex flex-col gap-4" @submit.prevent="submit">
      <label class="flex flex-col gap-1.5 text-sm">
        {{ t("auth.email") }}
        <input ref="email" v-model="email" class="ui-input" type="email" name="email" autocomplete="username webauthn" required maxlength="254" :disabled="!!pending" autofocus />
      </label>
      <UiField v-model="password" :label="t('auth.password')" type="password" name="password" autocomplete="current-password" required maxlength="128" :disabled="!!pending">
        <template #aside><a href="/auth/recovery" :target="target" rel="noopener" class="text-[13px] text-ui-text-muted ui-motion hover:text-ui-text">{{ t("auth.forgot") }}</a></template>
      </UiField>
      <label v-if="config.telemetryEnabled" class="flex cursor-pointer items-start gap-3 rounded-lg border border-ui-border bg-ui-sidebar p-3 text-sm">
        <input
          type="checkbox"
          name="telemetry-consent"
          class="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-ui-accent"
          :checked="userTelemetryConsent"
          :disabled="!!pending"
          @change="setUserTelemetryConsent(($event.target as HTMLInputElement).checked)"
        />
        <span class="min-w-0">
          <span class="block font-medium text-ui-text">{{ t("welcome.telemetryConsent") }}</span>
          <span class="mt-1 block text-xs leading-relaxed text-ui-text-muted">{{ t("welcome.telemetryConsentDescription") }}</span>
        </span>
      </label>
      <p v-if="captchaRequired" role="status" class="m-0 text-xs text-ui-text-muted">{{ t(checkingCaptcha ? "auth.captchaChecking" : "auth.captchaNotice") }}</p>
      <p v-if="error" role="alert" class="m-0 text-sm text-ui-danger">{{ error }}</p>
      <UiButton type="submit" variant="primary" class="h-9 text-sm" :loading="pending === 'password'" :disabled="!!pending">{{ t("auth.signIn") }}</UiButton>
      <template v-if="passkeysAvailable() || config.githubEnabled || config.googleEnabled">
        <div class="flex items-center gap-3 text-xs text-ui-text-faint" aria-hidden="true"><span class="h-px flex-1 bg-ui-border" />{{ t("auth.or") }}<span class="h-px flex-1 bg-ui-border" /></div>
        <UiButton v-if="passkeysAvailable()" class="h-9 text-sm" :loading="pending === 'passkey'" :disabled="!!pending" @click="passkey"><KeyRound :size="15" :stroke-width="1.75" aria-hidden="true" />{{ t("auth.signInWithPasskey") }}</UiButton>
        <div v-if="(config.githubEnabled || config.googleEnabled) && termsRequired">
          <div class="flex items-start gap-2.5 text-sm leading-relaxed text-ui-text-muted" :style="{ translate: `${termsMotion.position.value}px 0px` }">
            <UiCheckbox :id="`${id}-oauth-terms`" v-model="acceptedTerms" :aria-labelledby="`${id}-oauth-terms-label`" :aria-invalid="termsAttempted && !acceptedTerms ? 'true' : undefined" :aria-describedby="termsAttempted && !acceptedTerms ? `${id}-oauth-terms-error` : undefined" :disabled="!!pending" class="mt-1" />
            <span :id="`${id}-oauth-terms-label`">
              <label :for="`${id}-oauth-terms`">{{ `${t("auth.agreeToTerms")} ` }}</label>
              <a v-if="config.termsOfServiceUrl" :href="config.termsOfServiceUrl" target="_blank" rel="noopener noreferrer" class="text-ui-accent hover:underline">{{ t("auth.termsOfService") }}</a>
              <template v-if="config.termsOfServiceUrl && config.privacyTermsUrl">{{ ` ${t("auth.termsAnd")} ` }}</template>
              <a v-if="config.privacyTermsUrl" :href="config.privacyTermsUrl" target="_blank" rel="noopener noreferrer" class="text-ui-accent hover:underline">{{ t("auth.privacyTerms") }}</a>
            </span>
          </div>
          <p v-if="termsAttempted && !acceptedTerms" :id="`${id}-oauth-terms-error`" role="alert" class="m-0 mt-1 text-sm text-ui-danger">{{ t(`auth.${termsAttempted}TermsRequired`) }}</p>
        </div>
        <UiButton v-if="config.githubEnabled" class="h-9 border-[#24292f] bg-[#24292f] text-sm text-white enabled:hover:bg-[#32383f] enabled:active:bg-[#1b1f23]" :loading="pending === 'github'" :disabled="!!pending" @click="oauth('github')">
          <span class="h-4 w-4 flex-none bg-current [mask-position:center] [mask-repeat:no-repeat] [mask-size:contain]" :style="githubIconStyle" aria-hidden="true" />{{ t("auth.signInWithGithub") }}
        </UiButton>
        <UiButton v-if="config.googleEnabled" class="h-9 gap-2.5 border-[#747775] bg-white font-['Google_Sans',sans-serif] text-sm font-medium text-[#1f1f1f] enabled:hover:bg-[#f2f2f2] enabled:active:bg-[#e3e3e3]" :loading="pending === 'google'" :disabled="!!pending" @click="oauth('google')">
          <img :src="googleIcon" class="h-auto w-4.5 flex-none" alt="" />{{ t("auth.signInWithGoogle") }}
        </UiButton>
      </template>
    </form>
    <template v-if="registrationEnabled" #footer>
      <span>{{ t("auth.newHere") }} <a href="/auth/register" :target="target" rel="noopener" class="text-ui-accent hover:underline">{{ t("auth.createAccount") }}</a></span>
    </template>
  </AuthLayout>
</template>
