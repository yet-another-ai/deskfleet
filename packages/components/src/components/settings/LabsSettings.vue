<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { supportsWorkspaceNavigation } from "../../services/workspace-agent-navigation.ts"
import WorkspaceAgentSettings from "./WorkspaceAgentSettings.vue"

const { t } = useI18n()
const client = usePlatformClient()
const account = useAccountSession()
</script>

<template>
  <div class="mb-6">
    <h1 class="ui-page-title">{{ t("labsSettings.title") }}</h1>
    <p class="m-0 mt-1.5 text-sm text-ui-text-muted">{{ t("labsSettings.description") }}</p>
  </div>
  <WorkspaceAgentSettings v-if="supportsWorkspaceNavigation(client, !!account)" />
  <p v-else role="status" class="m-0 py-4 text-sm text-ui-text-muted">{{ t("labsSettings.unavailable") }}</p>
</template>
