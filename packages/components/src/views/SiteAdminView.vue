<script setup lang="ts">
import { BadgeCheck, ChartNoAxesCombined, Cloud, Gauge, RadioTower, Settings2, UserX, Users } from "@lucide/vue"
import { useMediaQuery } from "@vueuse/core"
import { computed, watch } from "vue"
import { useI18n } from "vue-i18n"
import { RouterView, useRoute } from "vue-router"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { useRecentAuthentication } from "../composables/useRecentAuthentication.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { router } from "../router/index.ts"
import { COMPACT_SETTINGS_QUERY } from "../services/navigation-motion.ts"
import ReauthDialog from "../components/auth/ReauthDialog.vue"
import SettingsLayout, { type SettingsSectionItem } from "../components/settings/SettingsLayout.vue"

const client = usePlatformClient()
const { t } = useI18n()
const route = useRoute()
const motion = useNavigationMotion()
const compact = useMediaQuery(COMPACT_SETTINGS_QUERY)
const session = useAccountSession()
const api = client.platform === "web" ? client.siteAdministration : undefined
const recent = useRecentAuthentication()
const reauthenticate = (password?: string) => api!.reauthenticate(password)
const authorized = computed(() => Boolean(session?.account.value.siteAdmin && api))

const sections = computed<SettingsSectionItem[]>(() => authorized.value ? [
  { to: { name: "site-admin-settings" }, icon: Settings2, label: t("siteAdmin.generalTitle"), group: "site", tone: "accent" },
  { to: { name: "site-admin-usage" }, icon: ChartNoAxesCombined, label: t("siteUsage.title"), group: "site", tone: "violet" },
  { to: { name: "site-admin-accounts" }, icon: Users, label: t("siteAdmin.accounts"), group: "site", tone: "sky" },
  { to: { name: "site-admin-turn" }, icon: RadioTower, label: t("siteAdmin.turnTitle"), group: "relay", tone: "emerald" },
  { to: { name: "site-admin-cloudflare-turn" }, icon: Cloud, label: t("siteAdmin.cloudflareTurnTitle"), group: "relay", tone: "amber" },
  { to: { name: "site-admin-plan-quotas" }, icon: Gauge, label: t("planQuotas.title"), group: "billing", tone: "accent" },
  { to: { name: "site-admin-manual-grants" }, icon: BadgeCheck, label: t("billing.enterpriseTeams"), group: "billing", tone: "emerald" },
  { to: { name: "site-admin-deletion-requests" }, icon: UserX, label: t("siteAdmin.deletionRequests"), group: "billing", tone: "pink" },
] : [])

watch([compact, () => route.name, authorized], ([isCompact, name, ok]) => {
  if (!isCompact && name === "site-admin" && ok) void router.replace({ name: "site-admin-settings" })
}, { immediate: true })
</script>

<template>
  <SettingsLayout :title="t('siteAdmin.title')" :sections="sections" :index="authorized && route.name === 'site-admin'" :index-route="{ name: 'site-admin' }" :motion="motion" :wide="route.name === 'site-admin-usage'" @back="router.replace('/')">
    <template v-if="session?.account.value.siteAdmin && api">
      <RouterView v-slot="{ Component }">
        <component :is="Component" :api="api" v-bind="route.meta.recentAuthentication ? { confirmed: recent.confirmed } : {}" />
      </RouterView>
      <ReauthDialog v-if="recent.prompting.value" :reauthenticate="reauthenticate" :send-email-code="() => api!.sendEmailCode()" :verify-email-code="(challenge, code) => api!.verifyEmailCode(challenge, code)" :authentication-methods="() => api!.authenticationMethods()" @settle="recent.settle" />
    </template>
    <template v-else>
      <h1 class="ui-page-title">{{ t("siteAdmin.title") }}</h1>
      <p role="alert" class="mt-3 text-sm text-ui-text-muted">{{ t("siteAdmin.forbidden") }}</p>
    </template>
  </SettingsLayout>
</template>
