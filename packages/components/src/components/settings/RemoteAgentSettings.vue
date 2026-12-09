<script setup lang="ts">
import type { HostSettingsState } from "../../composables/useHostSettings.ts"
import HostSettingsSection from "./HostSettingsSection.vue"

withDefaults(defineProps<{ state?: HostSettingsState; showFeedback?: boolean }>(), {
  showFeedback: true,
})
</script>

<template>
  <HostSettingsSection prefix="remoteAgents" :state="state" :show-feedback="showFeedback" />
</template>
