<script setup lang="ts">
import { useI18n } from "vue-i18n"
import { useHostSettings } from "../../composables/useHostSettings.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import UiButton from "../common/UiButton.vue"
import HostSettingsSection from "./HostSettingsSection.vue"
import WorktreeRootSettings from "./WorktreeRootSettings.vue"

const client = usePlatformClient()
const { t } = useI18n()
const hostSettings = useHostSettings({ immediate: client.platform !== "web" })
</script>

<template>
  <h1 class="ui-page-title mb-2">{{ t("worktreeSettings.title") }}</h1>
  <p class="mb-6 mt-0 text-[13px] leading-relaxed text-ui-text-muted">{{ t(client.platform === "web" ? "worktreeSettings.desktopOnly" : "worktreeSettings.scope") }}</p>
  <template v-if="client.platform !== 'web'">
    <section aria-labelledby="worktree-branches-heading" class="mb-8">
      <h2 id="worktree-branches-heading" class="ui-section-title mb-2">{{ t("worktreeSettings.branches") }}</h2>
      <div class="ui-card">
        <HostSettingsSection :keys="['worktrees.branchNaming']" :state="hostSettings" :show-feedback="false" />
      </div>
    </section>

    <section aria-labelledby="worktree-cleanup-heading" class="mb-8">
      <h2 id="worktree-cleanup-heading" class="ui-section-title mb-2">{{ t("worktreeSettings.cleanup") }}</h2>
      <div class="ui-card overflow-hidden">
        <HostSettingsSection prefix="worktrees.cleanup" :state="hostSettings" :show-feedback="false" />
      </div>
      <p class="mb-0 mt-2 text-[12px] leading-relaxed text-ui-text-muted">{{ t("worktreeSettings.cleanupNote") }}</p>
    </section>

    <p v-if="hostSettings.isLoading.value" role="status" class="my-3 text-[13px] text-ui-text-muted">{{ hostSettings.snapshot.value ? t("catalog.saving") : t("settings.loading") }}</p>
    <p v-if="hostSettings.error.value" role="alert" class="my-3 break-words text-[13px] text-ui-danger">{{ hostSettings.error.value }}</p>
    <UiButton v-if="!hostSettings.snapshot.value && hostSettings.error.value" type="button" :disabled="hostSettings.busy.value" class="mb-5" @click="hostSettings.reload()">{{ t("settings.retryLoad") }}</UiButton>

    <section aria-labelledby="worktree-storage-heading">
      <h2 id="worktree-storage-heading" class="ui-section-title mb-2">{{ t("worktreeSettings.storage") }}</h2>
      <div class="ui-card"><WorktreeRootSettings :state="hostSettings" :show-feedback="false" /></div>
    </section>
  </template>
</template>
