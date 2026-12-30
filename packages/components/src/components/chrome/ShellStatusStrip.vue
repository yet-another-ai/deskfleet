<script setup lang="ts">
import AccountNotices from "../sidebar/AccountNotices.vue"
import ActiveRemoteDesktops from "../sidebar/ActiveRemoteDesktops.vue"
import AppUpdateNotice from "../sidebar/AppUpdateNotice.vue"
import ProviderUpdateNotice from "../sidebar/ProviderUpdateNotice.vue"
import WindowsDesktopServiceNotice from "../sidebar/WindowsDesktopServiceNotice.vue"
</script>

<template>
  <!--
    Shell-level status: disconnect, revocation, remote desktops, and update notices
    stay visible when the sidebar is collapsed, closed on mobile, chromeless, or replaced
    by a fullWindow route. Keep these out of AppSidebar so they do not crush the session list.
  -->
  <div data-shell-status-strip class="flex shrink-0 flex-col bg-ui-sidebar">
    <AccountNotices />
    <ActiveRemoteDesktops />
    <ProviderUpdateNotice />
    <WindowsDesktopServiceNotice />
    <AppUpdateNotice />
  </div>
</template>
