<script setup lang="ts">
import { ChartNoAxesCombined, CreditCard, Gauge, Users } from "@lucide/vue"
import { useMediaQuery } from "@vueuse/core"
import { computed, watch } from "vue"
import { useI18n } from "vue-i18n"
import { RouterView, useRoute, useRouter } from "vue-router"
import SettingsLayout, { type SettingsSectionItem } from "../components/settings/SettingsLayout.vue"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { useTeamBilling } from "../composables/useTeamBilling.ts"
import { COMPACT_SETTINGS_QUERY } from "../services/navigation-motion.ts"

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const client = usePlatformClient()
const session = useAccountSession()
const billing = session ? useTeamBilling(session).billing : undefined
const motion = useNavigationMotion()
const compact = useMediaQuery(COMPACT_SETTINGS_QUERY)

const team = computed(() => session?.team.value)
const planLabel = computed(() => billing?.value ? t(`billing.plan.${billing.value.plan}`) : undefined)
const sections = computed<SettingsSectionItem[]>(() => [
  { to: { name: "team-settings" }, mobileTo: { name: "team-settings-general" }, icon: Users, label: t("team.settings"), mobileLabel: t("team.general"), tone: "accent", active: route.name === "team-settings-general" },
  { to: { name: "team-settings-plans" }, icon: client.mobile ? Gauge : CreditCard, label: t(client.mobile ? "team.usage" : "team.plansUsage"), value: planLabel.value, tone: "emerald" },
  { to: { name: "team-settings-ai-usage" }, icon: ChartNoAxesCombined, label: t("aiUsage.title"), tone: "violet" },
])

watch(compact, (isCompact, wasCompact) => {
  if (!isCompact && route.name === "team-settings-general") void router.replace({ name: "team-settings" })
  else if (isCompact && wasCompact === false && route.name === "team-settings") void router.replace({ name: "team-settings-general" })
}, { immediate: true })

function leave(): void {
  const state = window.history.state as { back?: string | null } | null
  if (state?.back != null) router.back()
  else void router.push({ name: "new-session" })
}
</script>

<template>
  <SettingsLayout :title="t('team.settings')" :sections="sections" :index="route.name === 'team-settings'" :index-route="{ name: 'team-settings' }" :motion="motion" :wide="route.name === 'team-settings-ai-usage'" @back="leave">
    <template v-if="team" #indexHeader>
      <div class="ui-card flex items-center gap-3.5 px-4 py-3.5 shadow-ui-card">
        <span class="ui-avatar squircle-lg h-11 w-11 text-base" aria-hidden="true">{{ team.name.trim().charAt(0).toUpperCase() || "T" }}</span>
        <div class="min-w-0 flex-1">
          <div class="flex items-center gap-2">
            <span class="truncate text-[15px] font-semibold text-ui-text">{{ team.name }}</span>
            <span v-if="planLabel" class="shrink-0 rounded bg-ui-badge px-1.5 py-0.5 text-[11px] font-medium leading-none text-ui-text-muted">{{ planLabel }}</span>
          </div>
          <div class="mt-0.5 truncate text-xs text-ui-text-muted">{{ t(team.role === "owner" ? "team.youAreOwner" : team.role === "admin" ? "team.youAreAdmin" : "team.youAreMember") }}</div>
        </div>
      </div>
    </template>
    <RouterView />
  </SettingsLayout>
</template>
