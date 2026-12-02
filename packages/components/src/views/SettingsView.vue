<script setup lang="ts">
import { Bell, Bot, Code, FlaskConical, GitBranch, Info, Palette, Plug, ShieldCheck, SlidersHorizontal } from "@lucide/vue"
import { useI18n } from "vue-i18n"
import { RouterView, useRoute, useRouter } from "vue-router"
import { useFeatureGate } from "../services/analytics.ts"
import { supportsWorkspaceNavigation } from "../services/workspace-agent-navigation.ts"
import GithubIcon from "../components/common/GithubIcon.vue"
import SettingsLayout from "../components/settings/SettingsLayout.vue"
import SidebarLink from "../components/sidebar/SidebarLink.vue"
import { useAccountSession } from "../composables/useAccountSession.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { useNavigationMotion } from "../composables/useNavigationMotion.ts"

const { t } = useI18n()
const router = useRouter()
const route = useRoute()
const account = useAccountSession()
const client = usePlatformClient()
const motion = useNavigationMotion()
const pushNotificationsEnabled = useFeatureGate("mobile_push_notifications")

// Section links replace their history entry, so the previous entry is the page Settings opened from.
function leave(): void {
  const state = window.history.state as { back?: string | null } | null
  if (state?.back != null) router.back()
  else void router.push({ name: "new-session" })
}
</script>

<template>
  <SettingsLayout :motion="motion" @back="leave">
    <template #nav>
      <SidebarLink :to="{ name: 'settings-preferences' }" :icon="SlidersHorizontal" :label="t('settings.preferences')" replace />
      <SidebarLink v-if="client.platform !== 'web'" :to="{ name: 'settings-worktrees' }" :icon="GitBranch" :label="t('worktreeSettings.title')" replace />
      <SidebarLink :to="{ name: 'settings-appearance' }" :icon="Palette" :label="t('settings.appearance')" replace />
      <SidebarLink v-if="!client.mobile || pushNotificationsEnabled" :to="{ name: 'settings-notifications' }" :icon="Bell" :label="t('settings.notifications')" replace />
      <SidebarLink v-if="account" :to="{ name: 'settings-github' }" :icon="GithubIcon" :label="t('githubSettings.title')" replace />
      <SidebarLink v-if="client.platform !== 'web' && (client.onboarding || (client.platform === 'win32' && client.windowsDesktopService))" :to="{ name: 'settings-permissions' }" :icon="ShieldCheck" :label="t('permissionsSettings.title')" replace />
      <SidebarLink v-if="!account || account.machine.value" :to="{ name: 'settings-agents' }" :icon="Bot" :label="t('settings.agents')" replace />
      <SidebarLink v-if="!account || account.machine.value" :to="{ name: 'settings-mcp-servers' }" :icon="Plug" :label="t('mcpServers.title')" replace />
      <SidebarLink :to="{ name: 'settings-developer' }" :icon="Code" :label="t('developerSettings.title')" :class="{ 'ui-nav-active': route.matched.some(record => record.path === '/settings/developer') }" replace />
      <SidebarLink v-if="supportsWorkspaceNavigation(client, !!account)" :to="{ name: 'settings-labs' }" :icon="FlaskConical" :label="t('labsSettings.title')" replace />
      <SidebarLink :to="{ name: 'settings-about' }" :icon="Info" :label="t('aboutSettings.title')" replace />
    </template>
    <RouterView />
  </SettingsLayout>
</template>
