<script setup lang="ts">
import { computed } from "vue"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import AccountNotices from "../sidebar/AccountNotices.vue"
import ActiveRemoteDesktops from "../sidebar/ActiveRemoteDesktops.vue"
import AppUpdateNotice from "../sidebar/AppUpdateNotice.vue"
import ProviderUpdateNotice from "../sidebar/ProviderUpdateNotice.vue"
import WindowsDesktopServiceNotice from "../sidebar/WindowsDesktopServiceNotice.vue"

defineProps<{ placement: "sidebar" | "mobile-header" }>()
const host = usePlatformClient()
const layout = useLayoutStore()
const noticePlacement = computed(() =>
  host.central && (host.mobile || (host.platform === "web" && layout.compact)) ? "mobile-header" : "sidebar",
)
</script>

<template>
  <div
    v-if="placement === noticePlacement"
    data-shell-status-strip
    class="flex shrink-0 flex-col bg-ui-sidebar"
    :class="placement === 'sidebar' && 'max-h-[30dvh] overflow-y-auto overscroll-contain'"
  >
    <AccountNotices />
    <ActiveRemoteDesktops v-if="placement === 'mobile-header'" />
    <ProviderUpdateNotice />
    <WindowsDesktopServiceNotice />
    <AppUpdateNotice />
    <ActiveRemoteDesktops v-if="placement === 'sidebar'" />
  </div>
</template>
