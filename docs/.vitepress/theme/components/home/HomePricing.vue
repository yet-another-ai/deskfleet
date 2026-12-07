<script setup lang="ts">
import { computed, onMounted } from "vue"
import { useFetch } from "@vueuse/core"
import { useI18n } from "vue-i18n"
import { formatBillingPrice, type BillingInterval, type PublicPricing } from "@deskfleet/client/billing"
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { appendAttributionParams } from "@deskfleet/client/marketing-attribution"
import { trackAcquisitionConversion, userTelemetryConsent } from "@deskfleet/components/services/analytics.ts"
import { fileSize } from "@deskfleet/components/services/file-format.ts"
import { pricingCopy } from "./pricing-locales.ts"

const props = defineProps<{ locale: AppLocale }>()
const { t } = useI18n()
const copy = computed(() => pricingCopy[props.locale])
const hosted = "https://deskfleet.yetanother.ai"
const plansUrl = computed(() => appendAttributionParams(hosted + "/#/team/settings/plans", userTelemetryConsent.value))
const startUrl = computed(() => appendAttributionParams(hosted, userTelemetryConsent.value))
const { data: catalog, error, isFetching, execute } = useFetch(hosted + "/api/pricing", {
  credentials: "omit",
}, { immediate: false, timeout: 15000 }).json<PublicPricing>()
onMounted(() => { void execute() })
const periods: BillingInterval[] = ["month", "year"]
const plans = computed(() => catalog.value?.planCatalog ?? [])
const ratesUnavailable = computed(() => catalog.value?.paymentsAvailable && catalog.value.prices === null)
const trialDays = computed(() => (catalog.value?.paymentsAvailable ? catalog.value.trialDays ?? 0 : 0))
const showCredits = computed(() => plans.value.some(plan => plan.superAgentTokens !== 0))

function price(plan: string, period: BillingInterval) {
  const offer = catalog.value?.prices?.find(value => value.plan === plan && value.interval === period)
  return offer ? formatBillingPrice(offer, intlLocale(props.locale)) : t("billing.comparison.priceUnavailable")
}

function quota(value: number | null) {
  return value === null ? t("team.unlimited") : value.toLocaleString(intlLocale(props.locale))
}

function relay(value: number | null) {
  if (value === null) return t("team.unlimited")
  if (value === 0) return t("billing.notIncluded")
  if (value % 1_073_741_824 === 0) return t("billing.comparison.relayAmount", { amount: quota(value / 1_073_741_824) })
  return fileSize(value)
}

function openedHostedApp() {
  trackAcquisitionConversion("marketing_get_started_clicked", { destination: "cloud", source: "pricing" })
}
</script>

<template>
  <section id="pricing" class="mx-auto w-[min(1180px,calc(100%-48px))] scroll-mt-[var(--home-sticky-top)] pt-[clamp(4rem,9vw,8rem)]" aria-labelledby="pricing-heading">
    <header class="mb-8 max-w-[54rem]">
      <h2 id="pricing-heading" class="home-heading">{{ copy.title }}</h2>
      <p class="m-0 mt-4 text-[1.125rem] leading-[1.55] text-home-ink-2">{{ copy.lead }}</p>
    </header>

    <div v-if="plans.length" class="grid grid-cols-[repeat(auto-fit,minmax(min(100%,16rem),1fr))] gap-4">
      <article v-for="plan in plans" :key="plan.plan" class="row-span-4 grid min-w-0 grid-rows-subgrid rounded-[1.25rem] border border-home-edge bg-home-panel p-[clamp(1rem,2vw,1.5rem)]">
        <h3 class="m-0 text-[1.5rem] leading-[1.25]">{{ t('billing.plan.' + plan.plan) }}</h3>
        <p v-if="plan.plan === 'free'" class="m-0 text-[1.15rem] font-bold">{{ copy.free }}</p>
        <p v-else-if="plan.plan === 'enterprise'" class="m-0 text-[1.15rem] font-bold">{{ copy.custom }}</p>
        <p v-else-if="!catalog?.paymentsAvailable" class="m-0 text-[1.15rem] font-bold">{{ copy.noSales }}</p>
        <p v-else-if="ratesUnavailable" class="m-0 text-[1.15rem] font-bold">{{ t('billing.comparison.priceUnavailable') }}</p>
        <div v-else>
          <dl class="m-0">
            <div v-for="period in periods" :key="period" class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-[0.15rem]">
              <dt class="text-home-ink-2">{{ period === 'month' ? copy.months : copy.years }}</dt>
              <dd class="m-0 text-[1.15rem] font-bold">{{ price(plan.plan, period) }}</dd>
            </div>
          </dl>
          <p v-if="trialDays > 0" class="m-0 mt-[0.45rem] text-[0.85rem] font-semibold text-home-ink-2">{{ copy.trial(trialDays) }}</p>
        </div>
        <dl class="m-0 [&>div]:flex [&>div]:flex-wrap [&>div]:justify-between [&>div]:gap-x-3 [&>div]:gap-y-[0.15rem] [&>div]:border-t [&>div]:border-home-edge [&>div]:py-[0.7rem] [&>div]:text-[0.875rem]">
          <div><dt class="text-home-ink-2">{{ t('team.usageMembers') }}</dt><dd class="m-0 font-semibold">{{ quota(plan.maxMembers) }}</dd></div>
          <div><dt class="text-home-ink-2">{{ copy.sessions }}</dt><dd class="m-0 font-semibold">{{ quota(plan.maxActiveSessions) }}</dd></div>
          <div><dt class="text-home-ink-2">{{ t('billing.turnsPerSession') }}</dt><dd class="m-0 font-semibold">{{ quota(plan.maxTurnsPerSession) }}</dd></div>
          <div><dt class="text-home-ink-2">{{ copy.relay }}</dt><dd class="m-0 font-semibold">{{ relay(plan.turnBytes) }}</dd></div>
          <div><dt class="text-home-ink-2">{{ t('billing.comparison.teamTurn') }}</dt><dd class="m-0 font-semibold">{{ t(plan.teamTurnServers ? 'billing.comparison.included' : 'billing.notIncluded') }}</dd></div>
          <div v-if="showCredits"><dt class="text-home-ink-2">{{ t('billing.comparison.monthlyCredits') }}</dt><dd class="m-0 font-semibold">{{ quota(plan.superAgentTokens) }}</dd></div>
        </dl>
        <footer v-if="plan.plan === 'enterprise' && catalog?.enterpriseContactEmail">
          <a class="font-semibold text-home-ink underline underline-offset-[0.2em] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus" :href="'mailto:' + catalog.enterpriseContactEmail">{{ t('billing.contactEnterprise') }}</a>
        </footer>
      </article>
    </div>

    <div v-if="!plans.length || ratesUnavailable || error" class="my-5 flex flex-wrap items-center gap-x-5 gap-y-3 text-home-ink-2">
      <span v-if="isFetching" role="status">{{ copy.loading }}</span>
      <span v-else-if="error" role="status">{{ copy.unavailable }}</span>
      <span v-else-if="catalog && !plans.length" role="status">{{ copy.noPlans }}</span>
      <button v-if="error || ratesUnavailable" type="button" class="cursor-pointer font-semibold text-home-ink underline underline-offset-[0.2em] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus" :disabled="isFetching" @click="execute()">{{ copy.retry }}</button>
    </div>
    <p v-if="plans.length" class="my-5 text-home-ink-2">{{ copy.relayHelp }}</p>
    <div class="flex flex-wrap items-center gap-x-5 gap-y-3">
      <a v-if="!catalog || plans.length" class="home-button home-button--solid" :href="startUrl" @click="openedHostedApp">{{ copy.start }}</a>
      <a v-if="!catalog || plans.length" class="font-semibold text-home-ink underline underline-offset-[0.2em] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus" :href="plansUrl" @click="openedHostedApp">{{ copy.compare }}</a>
      <a class="font-semibold text-home-ink underline underline-offset-[0.2em] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus" href="https://github.com/yet-another-ai/deskfleet/blob/main/agents/docs/self-hosted.md">{{ copy.selfHost }}</a>
    </div>
  </section>
</template>
