<script setup lang="ts">
import AccountNotices from "../sidebar/AccountNotices.vue"
import ActiveRemoteDesktops from "../sidebar/ActiveRemoteDesktops.vue"
import AppUpdateNotice from "../sidebar/AppUpdateNotice.vue"
import ProviderUpdateNotice from "../sidebar/ProviderUpdateNotice.vue"
import WindowsDesktopServiceNotice from "../sidebar/WindowsDesktopServiceNotice.vue"

defineProps<{ target: HTMLElement | null }>()
</script>

<template>
  <!-- Move the same notices so open dialogs and update subscriptions survive sidebar toggles. -->
  <Teleport :to="target ?? 'body'" :disabled="!target">
    <div data-shell-status-strip class="flex max-h-[30dvh] shrink-0 flex-col overflow-y-auto overscroll-contain bg-ui-sidebar">
      <AccountNotices />
      <ActiveRemoteDesktops />
      <ProviderUpdateNotice />
      <WindowsDesktopServiceNotice />
      <AppUpdateNotice />
    </div>
  </Teleport>
</template>
