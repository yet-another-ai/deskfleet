<script setup lang="ts">
import { computed, inject } from "vue"
import { storeToRefs } from "pinia"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import WindowToolbar from "./WindowToolbar.vue"
import { paneBottomBarTargetKey } from "./windowHeaderActions.ts"

const platformClient = usePlatformClient()
withDefaults(defineProps<{ sidebar?: boolean }>(), { sidebar: true })

const appearance = useAppearanceStore()
const layout = useLayoutStore()
const { compact, keyboardOpen, sidebarOpen } = storeToRefs(layout)
const mobileBottomBar = computed(() => compact.value && appearance.settings.mobileBottomBar)
const platform = platformClient.platform
const bottomBarTarget = inject(paneBottomBarTargetKey, undefined)
const bottomTarget = computed(() => mobileBottomBar.value ? bottomBarTarget?.value : undefined)
</script>

<template>
  <!-- The main pane's bar: top title bar by default, bottom toolbar when opted in on compact viewports. -->
  <Teleport :disabled="!bottomTarget" defer :to="bottomTarget ?? 'body'">
    <header
      v-show="!mobileBottomBar || !keyboardOpen"
      data-pane-header
      class="box-content flex h-12 shrink-0 items-center gap-2"
      :class="mobileBottomBar
        ? 'mobile-bottom-bar border-t border-ui-border bg-ui-canvas px-3 pb-[var(--safe-area-bottom,0px)]'
        : ['app-drag titlebar-overlay-inset pr-2', !sidebarOpen && platform === 'darwin' ? 'pl-20' : 'pl-3']"
    >
      <WindowToolbar v-if="compact || !sidebarOpen" :sidebar="sidebar" />
      <div class="min-w-0 flex-1 truncate text-sm font-medium">
        <slot />
      </div>
      <slot name="actions" />
    </header>
  </Teleport>
</template>
