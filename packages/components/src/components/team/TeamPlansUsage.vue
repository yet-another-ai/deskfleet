<script setup lang="ts">
import { ExternalLink, Info, Mail } from "@lucide/vue"
import { useAsyncState, useEventListener } from "@vueuse/core"
import { computed, ref, useId, watch } from "vue"
import { useI18n } from "vue-i18n"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import type { BillingInterval, CheckoutSelection } from "@deskfleet/client/billing"
import type { Team } from "@deskfleet/client/central"
import { HttpError } from "@deskfleet/client/http-central"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { fileSize } from "../../services/file-format.ts"
import { beginAnalyticsPlanRefresh, trackEvent } from "../../services/analytics.ts"
import { billingFailure } from "../../services/billing-events.ts"
import UiButton from "../common/UiButton.vue"
import AgentNotice from "../session/AgentNotice.vue"
import UsageMeter from "./UsageMeter.vue"
import PlanComparison from "./PlanComparison.vue"

const props = defineProps<{ team: Team }>()
const { t, locale } = useI18n()
const id = useId()
const account = useAccountSession()!
const client = usePlatformClient()
const mobile = computed(() => !!client.mobile)
const central = account.central
const pending = ref<CheckoutSelection | "portal">()
const checkoutOpened = ref(false)
const actionError = ref<string>()
const interval = ref<BillingInterval>("month")
// A retried checkout reuses its request id so the server can return the same attempt.
const checkoutIds = new Map<string, string>()
// Checkout also checks Stripe history. Keep a rejected trial hidden for this Team view
// even when the local billing summary still reports eligibility.
let trialRejected = false
const { state, isLoading, error, executeImmediate: load } = useAsyncState(async () => {
  const updatePlan = beginAnalyticsPlanRefresh(props.team.id)
  const billing = await central.billing(props.team.id)
  updatePlan(billing.plan)
  return trialRejected ? { ...billing, trialEligible: false } : billing
}, undefined, { onError: () => {} })
watch(() => account.account.value.user?.id, () => { checkoutIds.clear(); checkoutOpened.value = false })
// Checkout and the billing portal finish in another tab or the system browser.
useEventListener(window, "focus", () => { void load() })

const date = (value: string) => new Intl.DateTimeFormat(intlLocale(locale.value as AppLocale), { dateStyle: "medium" }).format(new Date(value))
const count = (value: number) => String(value)
const subscription = computed(() => state.value?.subscription ?? undefined)
const paymentProblem = computed(() => ["past_due", "unpaid", "incomplete"].includes(subscription.value?.status ?? ""))
const status = computed(() => {
  const value = subscription.value
  if (!value || (state.value?.manualGrant || state.value?.enterpriseOverride)) return undefined
  if (paymentProblem.value) return { text: t("billing.paymentIssue"), tone: "bg-ui-danger/10 text-ui-danger" }
  if (!value.paidThrough) return undefined
  if (value.status === "trialing") {
    return value.cancelAtPeriodEnd
      ? { text: t("billing.trialEnds", { date: date(value.paidThrough) }), tone: "bg-ui-warning/12 text-ui-warning" }
      : { text: t("billing.trialBills", { date: date(value.paidThrough) }), tone: "bg-ui-accent/10 text-ui-accent" }
  }
  return value.cancelAtPeriodEnd
    ? { text: t("billing.ends", { date: date(value.paidThrough) }), tone: "bg-ui-warning/12 text-ui-warning" }
    : { text: t("billing.renews", { date: date(value.paidThrough) }), tone: "" }
})
// An existing or still-payable subscription is changed in the portal, never by a second checkout.
const hasSubscription = computed(() => !!subscription.value && (["go", "pro"].includes(state.value!.plan) || !["canceled", "incomplete_expired"].includes(subscription.value.status)))
const billingAdmin = computed(() => !!state.value?.canManageBilling && state.value.paymentsAvailable)
const offers = computed(() => billingAdmin.value && !hasSubscription.value && !state.value!.manualGrant && !state.value!.enterpriseOverride)
const enterpriseContact = computed(() => {
  const email = state.value?.enterpriseContactEmail?.trim()
  return email && !state.value?.manualGrant && !state.value?.enterpriseOverride ? email : undefined
})
const caption = computed(() => {
  const value = state.value
  if (value?.limits.turnBytes === 0) return mobile.value ? undefined : t("billing.trafficNotIncluded")
  if (!value?.limits.turnBytes) return undefined
  const remaining = Math.max(0, value.limits.turnBytes - Number(value.usage.relayedBytes))
  const left = t("billing.remaining", { amount: fileSize(remaining) })
  return value.nextResetAt ? `${left} · ${t("billing.resets", { date: date(value.nextResetAt) })}` : left
})

let viewed = false
const recoveryViewed = new Set<string>()
watch(state, value => {
  if (!value || mobile.value) return
  if (!viewed) {
    viewed = true
    trackEvent("billing_plans_viewed", {
      current_plan: value.plan, can_manage: value.canManageBilling, payments_available: value.paymentsAvailable,
      has_subscription: hasSubscription.value, enterprise_contact_available: !!enterpriseContact.value,
    })
  }
  const status = value.subscription?.status
  if (billingAdmin.value && (status === "past_due" || status === "unpaid" || status === "incomplete") && !recoveryViewed.has(status)) {
    recoveryViewed.add(status)
    trackEvent("billing_payment_recovery_viewed", { subscription_status: status })
  }
})

function selectInterval(value: BillingInterval): void {
  if (interval.value === value) return
  interval.value = value
}

async function open(target: CheckoutSelection | "portal", source: "manage" | "payment_recovery" = "manage"): Promise<void> {
  if (pending.value) return
  pending.value = target
  actionError.value = undefined
  const actor = account.account.value.user?.id
  const teamId = props.team.id
  const sameActor = () => account.account.value.user?.id === actor && account.teamId.value === teamId
  try {
    if (target === "portal") {
      trackEvent("billing_portal", { outcome: "started", source })
      try {
        await central.billingPortal(props.team.id)
      } catch (reason) {
        if (sameActor()) trackEvent("billing_portal", { outcome: "failed", source, reason: billingFailure(reason) })
        throw reason
      }
    }
    else {
      const { plan, start } = target
      const key = `${teamId}:${plan}:${interval.value}:${start}`
      const requestId = checkoutIds.get(key) ?? crypto.randomUUID()
      checkoutIds.set(key, requestId)
      const metadata = { target_plan: plan, start, interval: interval.value, request_id: requestId }
      trackEvent("billing_checkout", { outcome: "started", ...metadata })
      try {
        await central.checkout(teamId, { plan, start, requestId, interval: metadata.interval })
      }
      catch (reason) {
        if (sameActor()) trackEvent("billing_checkout", { outcome: "failed", ...metadata, reason: billingFailure(reason) })
        if (reason instanceof HttpError && reason.code === "trial_unavailable" && sameActor()) {
          checkoutIds.delete(key)
          trialRejected = true
          actionError.value = t("billing.trialUnavailable")
          await load()
          return
        }
        if (reason instanceof HttpError && reason.code === "checkout_finished") checkoutIds.delete(key)
        throw reason
      }
      // Opening succeeded; it replaces any previous unpaid attempt for this Team.
      if (!sameActor()) return
      checkoutIds.clear()
      checkoutOpened.value = true
    }
  } catch (reason) { actionError.value = reason instanceof Error ? reason.message : String(reason) }
  finally { pending.value = undefined }
}
</script>

<template>
  <section :aria-labelledby="`${id}-title`" class="mb-8">
    <header class="mb-8">
      <h1 :id="`${id}-title`" class="ui-page-title">{{ t(mobile ? "team.usage" : "team.plansUsage") }}</h1>
      <p class="m-0 mt-1 truncate text-[13px] text-ui-text-muted">{{ team.name }}</p>
    </header>
    <p v-if="isLoading && !state" role="status" class="ui-card m-0 p-4 text-sm text-ui-text-muted">{{ t("team.usageLoading") }}</p>
    <div v-else-if="error && !state" class="ui-card flex items-center justify-between gap-4 p-4">
      <p role="alert" class="m-0 text-sm text-ui-danger">{{ t("team.usageError") }}</p>
      <UiButton class="shrink-0" @click="load()">{{ t("team.usageRetry") }}</UiButton>
    </div>
    <div v-else-if="state" class="flex flex-col gap-3">
      <AgentNotice v-if="!mobile && paymentProblem && billingAdmin" tone="danger" :text="t('billing.paymentIssueDescription')">
        <UiButton size="sm" class="shrink-0" :loading="pending === 'portal'" @click="open('portal', 'payment_recovery')">{{ t("billing.fixPayment") }}</UiButton>
      </AgentNotice>
      <AgentNotice v-if="!mobile && checkoutOpened && !hasSubscription" tone="progress" :text="t('billing.checkoutOpened')" />
      <div class="ui-card" data-team-plan>
        <div v-if="!mobile" class="flex flex-wrap items-start justify-between gap-x-4 gap-y-3 p-4">
          <div class="min-w-0">
            <div class="flex flex-wrap items-center gap-2">
              <p class="m-0 text-base font-semibold">{{ t(`billing.plan.${state.plan}`) }}</p>
              <span v-if="status" class="ui-badge" :class="status.tone">{{ status.text }}</span>
            </div>
            <p v-if="state.plan === 'selfHosted'" class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("billing.selfHostedDescription") }}</p>
            <p v-if="(state.manualGrant || state.enterpriseOverride) && subscription" class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("billing.manualGrantSubscription", { plan: t(`billing.plan.${subscription.plan}`) }) }}</p>
          </div>
          <UiButton v-if="billingAdmin && subscription" class="shrink-0" :loading="pending === 'portal'" @click="open('portal')">{{ t("billing.manage") }}<ExternalLink :size="13" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        </div>
        <div :class="!mobile && 'border-t border-ui-border-strong'">
          <UsageMeter data-team-usage="traffic" :label="t('team.relayedTraffic')" :hint="t('billing.trafficHint')" :used="Number(state.usage.relayedBytes)" :limit="state.limits.turnBytes" :format="fileSize" :caption="caption" />
          <UsageMeter data-team-usage="sessions" class="border-t border-ui-border-strong" :label="t('team.activeSessions')" :hint="t('team.activeSessionsHint')" :used="state.usage.activeSessionCount" :limit="state.limits.maxActiveSessions" :format="count" />
          <UsageMeter data-team-usage="members" class="border-t border-ui-border-strong" :label="t('team.usageMembers')" :hint="t('team.usageMembersHint')" :used="state.usage.memberCount" :limit="state.limits.maxMembers" :format="count" />
          <div v-if="account.superAgentEnabled.value && state.plan !== 'selfHosted'" data-team-usage="tokens" class="flex min-h-14 items-center justify-between gap-4 border-t border-ui-border-strong px-4 py-3.5">
            <h3 class="m-0 text-sm font-normal">{{ t("billing.comparison.monthlyCredits") }}</h3>
            <span class="text-sm tabular-nums">{{ state.limits.superAgentTokens ?? t("team.unlimited") }}</span>
          </div>
          <div data-team-usage="turns" class="flex min-h-14 items-center justify-between gap-4 border-t border-ui-border-strong px-4 py-3.5">
            <div class="flex min-w-0 items-center gap-1">
              <h3 class="m-0 truncate text-sm font-normal">{{ t("billing.turnsPerSession") }}</h3>
              <UiButton variant="ghost" size="icon" :label="t('billing.turnsPerSessionHint')" class="-my-1"><Info :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
            </div>
            <span v-if="state.limits.maxTurnsPerSession === null" class="ui-badge shrink-0">{{ t("team.unlimited") }}</span>
            <span v-else class="shrink-0 text-sm tabular-nums">{{ t("billing.turnsPerSessionLimit", { count: state.limits.maxTurnsPerSession }) }}</span>
          </div>
        </div>
      </div>
      <section v-if="!mobile && state.plan !== 'selfHosted'" class="mt-5 flex flex-col gap-4" :aria-labelledby="`${id}-compare`">
        <div>
          <h2 :id="`${id}-compare`" class="m-0 text-base font-semibold">{{ t("billing.comparison.title") }}</h2>
          <p class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("billing.comparison.subtitle") }}</p>
        </div>
        <div v-if="state.paymentsAvailable" class="flex flex-wrap items-center justify-between gap-3" data-billing-interval>
          <p class="m-0 text-[13px] text-ui-text-muted">{{ t("billing.chooseInterval") }}</p>
          <div role="group" :aria-label="t('billing.chooseInterval')" class="ui-segmented">
            <button type="button" class="ui-segment" :class="interval === 'month' && 'ui-segment-active'" :aria-pressed="interval === 'month'" data-billing-interval-option="month" @click="selectInterval('month')">{{ t("billing.interval.month") }}</button>
            <button type="button" class="ui-segment" :class="interval === 'year' && 'ui-segment-active'" :aria-pressed="interval === 'year'" data-billing-interval-option="year" @click="selectInterval('year')">{{ t("billing.interval.year") }}</button>
          </div>
        </div>
        <p v-if="state.paymentsAvailable" class="m-0 text-xs text-ui-text-muted">{{ t(`billing.offerInterval.${interval}`) }} · {{ t("billing.comparison.monthlyReset") }}</p>
        <PlanComparison :billing="state" :show-super-agent="account.superAgentEnabled.value === true" :interval="interval" :offers="offers" :pending="pending" @select="open" />
      </section>
      <p v-if="!mobile && state.plan === 'free' && state.paymentsAvailable && !state.canManageBilling" class="m-0 text-[13px] text-ui-text-muted">{{ t("billing.askOwner") }}</p>
      <div v-if="!mobile && enterpriseContact" class="ui-card flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between" data-billing-offer="enterprise">
        <div class="min-w-0">
          <p class="m-0 text-sm font-semibold">{{ t("billing.plan.enterprise") }}</p>
          <p class="m-0 mt-1 text-[13px] text-ui-text-muted">{{ t("billing.offer.enterprise") }}</p>
        </div>
        <a class="ui-button shrink-0" :href="`mailto:${enterpriseContact}`" @click="trackEvent('billing_enterprise_contact_clicked', {})">{{ t("billing.contactEnterprise") }}<Mail :size="13" :stroke-width="1.75" aria-hidden="true" /></a>
      </div>
      <p v-if="!mobile && actionError" role="alert" class="m-0 text-sm text-ui-danger">{{ actionError }}</p>
    </div>
  </section>
</template>
