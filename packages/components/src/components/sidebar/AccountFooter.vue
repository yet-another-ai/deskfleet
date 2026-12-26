<script setup lang="ts">
import { ChevronsUpDown, CreditCard, Gauge, KeyRound, LogOut, Plus, Settings, ShieldCheck, UserPlus } from "@lucide/vue"
import { storeToRefs } from "pinia"
import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useTeamBilling } from "../../composables/useTeamBilling.ts"
import { router } from "../../router/index.ts"
import { trackEvent } from "../../services/analytics.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import UiButton from "../common/UiButton.vue"
import UiDropdownMenu from "../common/UiDropdownMenu.vue"
import { UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator } from "../common/ui-menu.ts"
import UserAvatar from "../common/UserAvatar.vue"
import BillingEntry from "./BillingEntry.vue"

const { t } = useI18n()
const session = useAccountSession()!
const client = usePlatformClient()
const { shellScope } = storeToRefs(useLayoutStore())
const { billing } = useTeamBilling(session)
const planLabel = computed(() => billing.value ? t(`billing.plan.${billing.value.plan}`) : undefined)
const triggerLabel = computed(() => {
  const user = session.account.value.user?.name ?? ""
  const team = session.team.value?.name
  return team ? `${team} · ${user}` : user
})

function openBilling(): void {
  if (!client.mobile) trackEvent("billing_entry_clicked", { source: "team_menu", current_plan: billing.value?.plan, action: "view" })
  session.openSettings("plans")
}
function security(): void { session.central.openAccountSettings().catch((reason: unknown) => { session.notice.value = reason instanceof Error ? reason.message : String(reason) }) }
function signOut(): void { session.signOut().catch((reason: unknown) => { session.notice.value = reason instanceof Error ? reason.message : String(reason) }) }
</script>

<template>
  <BillingEntry v-if="session.team.value && !client.mobile" />
  <footer class="flex min-h-13 shrink-0 items-center gap-1 border-t border-ui-border px-2 py-1">
    <div v-if="session.account.value.user" class="app-no-drag min-w-0 flex-1" data-account-menu>
      <UiDropdownMenu :label="triggerLabel" trigger-variant="row" trigger-class="min-h-10 py-1" side="top" menu-class="min-w-56 w-[var(--reka-dropdown-menu-trigger-width)]" scrollable>
        <template #trigger>
          <UserAvatar :name="session.account.value.user.name" :email="session.account.value.user.email" :size="26" class="text-xs" />
          <span class="flex min-w-0 flex-1 flex-col text-left leading-tight">
            <span class="flex min-w-0 items-center gap-1.5">
              <span class="min-w-0 truncate text-[13px] font-medium text-ui-text">{{ session.team.value?.name ?? session.account.value.user.name }}</span>
              <span v-if="planLabel && session.team.value" data-team-plan-badge class="shrink-0 rounded bg-ui-hover px-1.5 py-0.5 text-[10px] font-medium leading-none text-ui-text-muted">{{ planLabel }}</span>
            </span>
            <span v-if="session.team.value" class="truncate text-[11px] text-ui-text-faint">{{ session.account.value.user.name }}</span>
          </span>
          <ChevronsUpDown :size="13" class="shrink-0 text-ui-text-faint" aria-hidden="true" />
        </template>
        <div class="-mx-1 border-b border-ui-border px-3.5 py-2.5">
          <div class="truncate text-[13px] font-medium">{{ session.account.value.user.name }}</div>
          <div v-if="session.account.value.user.email" class="mt-0.5 truncate text-xs text-ui-text-muted">{{ session.account.value.user.email }}</div>
          <div class="mt-0.5 truncate text-xs text-ui-text-faint">{{ session.account.value.serverUrl }}</div>
          <div v-if="session.site.value" class="mt-0.5 truncate text-xs text-ui-text-muted">{{ session.site.value.siteName }}</div>
        </div>
        <template v-if="session.teams.value.length && shellScope.showGlobalNavigation">
          <UiMenuLabel class="pt-2 pb-1 text-ui-text-faint">{{ t("team.teams") }}</UiMenuLabel>
          <UiMenuRadioGroup :model-value="session.teamId.value ?? undefined">
            <UiMenuRadioItem v-for="team in session.teams.value" :key="team.id" :value="team.id" :data-team-id="team.id" @select="session.selectTeam(team.id)">{{ team.name }}</UiMenuRadioItem>
          </UiMenuRadioGroup>
          <UiMenuSeparator />
        </template>
        <UiMenuItem v-if="session.team.value" :icon="Settings" @select="session.openSettings('team')">{{ t("team.settings") }}</UiMenuItem>
        <UiMenuItem v-if="session.team.value" :icon="client.mobile ? Gauge : CreditCard" @select="openBilling">{{ t(client.mobile ? "team.usage" : "billing.plansAndBilling") }}</UiMenuItem>
        <UiMenuItem v-if="shellScope.showGlobalNavigation && session.site.value?.allowTeamCreation" :icon="Plus" opens-dialog @select="session.dialog.value = 'create-team'">{{ t("team.create") }}</UiMenuItem>
        <UiMenuItem v-if="shellScope.showGlobalNavigation" :icon="UserPlus" opens-dialog @select="session.dialog.value = 'join-team'">{{ t("team.join") }}</UiMenuItem>
        <UiMenuSeparator />
        <UiMenuItem :icon="KeyRound" @select="security">{{ t("auth.security") }}</UiMenuItem>
        <UiMenuItem v-if="client.platform === 'web' && client.siteAdministration && session.account.value.siteAdmin" :icon="ShieldCheck" @select="router.push({ name: 'site-admin' })">{{ t("siteAdmin.title") }}</UiMenuItem>
        <UiMenuItem :icon="LogOut" @select="signOut">{{ t("account.signOut") }}</UiMenuItem>
      </UiDropdownMenu>
    </div>
    <slot />
    <UiButton variant="ghost" size="icon" :label="t('nav.settings')" @click="session.openSettings()"><Settings :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
  </footer>
</template>
