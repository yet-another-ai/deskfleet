<script setup lang="ts">
import { hasPermissionsSettings } from "@deskfleet/client/permissions"
import { Bell, Bot, ChevronRight, Code, FlaskConical, GitBranch, Info, ListChecks, Palette, Plug, ShieldCheck, SlidersHorizontal, TextQuote, Users } from "@lucide/vue"
import { useLocalStorage, useMediaQuery } from "@vueuse/core"
import { computed, watch } from "vue"
import { useI18n } from "vue-i18n"
import { RouterLink, RouterView, useRoute, useRouter } from "vue-router"
import { useFeatureGate } from "../services/analytics.ts"
import { COMPACT_SETTINGS_QUERY } from "../services/navigation-motion.ts"
import { supportsWorkspaceNavigation } from "../services/workspace-agent-navigation.ts"
import GithubIcon from "../components/common/GithubIcon.vue"
import UserAvatar from "../components/common/UserAvatar.vue"
import SettingsLayout, { type SettingsSectionItem } from "../components/settings/SettingsLayout.vue"
import { devicePermissionsApiKey, useOptionalPluginService } from "../sdk/index.ts"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { useOptionalMachineClient, usePlatformClient } from "../composables/usePlatformClient.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"
import { useAppearanceStore } from "../stores/appearance.ts"
import { useLayoutStore } from "../stores/layout.ts"
import { useProvidersStore } from "../stores/providers.ts"

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const account = useAccountSession()
const client = usePlatformClient()
const devicePermissions = useOptionalPluginService(devicePermissionsApiKey)
const appearance = useAppearanceStore()
const layout = useLayoutStore()
const providers = useOptionalMachineClient() ? useProvidersStore() : undefined
const motion = useNavigationMotion()
const compact = useMediaQuery(COMPACT_SETTINGS_QUERY)
const pushNotificationsEnabled = useFeatureGate("mobile_push_notifications")
const developerMode = useLocalStorage("deskfleet.developer-mode", false)

const user = computed(() => account?.account.value.user)
const team = computed(() => account?.team.value)
const sections = computed<SettingsSectionItem[]>(() => {
  const mode = appearance.settings.theme
  const themeLabel = t(mode === "light" ? "appearance.light" : mode === "dark" ? "appearance.dark" : "appearance.followSystem")
  const agentCount = providers?.ready && providers.providers.length > 0 ? String(providers.providers.length) : undefined
  return [
    { to: { name: "settings-preferences" }, icon: SlidersHorizontal, label: t("settings.preferences"), group: "general", tone: "accent" },
    ...(client.platform !== "web" ? [{ to: { name: "settings-worktrees" }, icon: GitBranch, label: t("worktreeSettings.title"), group: "general", tone: "emerald" as const }] : []),
    { to: { name: "settings-appearance" }, icon: Palette, label: t("settings.appearance"), value: themeLabel, group: "general", tone: "violet" },
    { to: { name: "settings-prompts" }, icon: TextQuote, label: t("promptSnippets.title"), group: "general", tone: "sky" },
    ...(!client.mobile || pushNotificationsEnabled.value ? [{ to: { name: "settings-notifications" }, icon: Bell, label: t("settings.notifications"), group: "general", tone: "amber" as const }] : []),
    ...(account ? [{ to: { name: "settings-github" }, icon: GithubIcon, label: t("githubSettings.title"), group: "integrations", tone: "slate" as const }] : []),
    ...(hasPermissionsSettings(client, { devicePermissions, mobilePushEnabled: pushNotificationsEnabled.value })
      ? [{ to: { name: "settings-permissions" }, icon: ShieldCheck, label: t("permissionsSettings.title"), group: "integrations", tone: "emerald" as const }] : []),
    ...(providers ? [
      { to: { name: "settings-agents" }, icon: Bot, label: t("settings.agents"), value: agentCount, group: "integrations", tone: "sky" as const },
      { to: { name: "settings-session-defaults" }, icon: ListChecks, label: t("settings.sessionDefaults"), group: "integrations", tone: "amber" as const },
      { to: { name: "settings-mcp-servers" }, icon: Plug, label: t("mcpServers.title"), group: "integrations", tone: "emerald" as const },
    ] : []),
    { to: { name: "settings-developer" }, icon: Code, label: t("developerSettings.title"), value: developerMode.value ? "ON" : undefined, group: "system", tone: "slate", active: route.matched.some(r => r.path === "/settings/developer") },
    ...(supportsWorkspaceNavigation(client, !!account) ? [{ to: { name: "settings-labs" }, icon: FlaskConical, label: t("labsSettings.title"), group: "system", tone: "pink" as const }] : []),
    { to: { name: "settings-about" }, icon: Info, label: t("aboutSettings.title"), group: "system", tone: "sky" },
  ]
})

watch([compact, () => route.name], ([isCompact, name]) => {
  if (!isCompact && name === "settings") void router.replace({ name: "settings-preferences" })
}, { immediate: true })

function leave(): void {
  const state = window.history.state as { back?: string | null } | null
  if (state?.back != null) router.back()
  else if (layout.chromelessRouteDiverged) layout.returnToScopedRoute()
  else void router.push("/")
}
</script>

<template>
  <SettingsLayout
    :title="t('nav.settings')"
    :sections="sections"
    :index="route.name === 'settings'"
    :index-route="{ name: 'settings' }"
    :parent-route="route.name === 'settings-developer-nat' ? { to: { name: 'settings-developer' }, label: t('developerSettings.title') } : undefined"
    :motion="motion"
    @back="leave"
  >
    <template v-if="user" #indexHeader>
      <div class="ui-card">
        <div class="flex items-center gap-3.5 px-4 py-3.5">
          <UserAvatar :name="user.name" :email="user.email" :size="44" class="text-sm" />
          <div class="min-w-0 flex-1">
            <div class="truncate text-[15px] font-semibold text-ui-text">{{ user.name }}</div>
            <div class="mt-0.5 truncate text-xs text-ui-text-muted">{{ user.email ?? account?.account.value.serverUrl }}</div>
          </div>
        </div>
        <RouterLink v-if="team" :to="{ name: 'team-settings' }" class="flex min-h-12 items-center gap-3 border-t border-ui-border-strong px-3.5 py-2.5 text-ui-text no-underline ui-motion hover:bg-ui-hover active:bg-ui-active">
          <span class="squircle-lg flex h-8 w-8 shrink-0 items-center justify-center bg-ui-accent/13 text-ui-accent" aria-hidden="true"><Users :size="17" :stroke-width="1.85" /></span>
          <span class="min-w-0 flex-1 truncate text-[15px]">{{ t("team.settings") }}</span>
          <span class="max-w-34 shrink-0 truncate text-[13px] text-ui-text-muted">{{ team.name }}</span>
          <ChevronRight :size="16" :stroke-width="2" class="shrink-0 text-ui-text-faint/75" aria-hidden="true" />
        </RouterLink>
      </div>
    </template>
    <RouterView />
  </SettingsLayout>
</template>
