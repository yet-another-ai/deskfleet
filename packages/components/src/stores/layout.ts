import { useBreakpoints, useLocalStorage } from "@vueuse/core"
import { defineStore } from "pinia"
import { computed, markRaw, onScopeDispose, ref, watch } from "vue"
import type { AgentSessionContext } from "@deskfleet/protocol/agent"
import { router } from "../router/index.ts"
import { usePlatformClient } from "../composables/usePlatformClient.ts"
import { createHiddenWorkspaces } from "../composables/useHiddenWorkspaces.ts"
import { createSidebarFilter } from "../composables/useSidebarFilter.ts"
import { createSidebarFolders } from "../composables/useSidebarFolders.ts"
import { createSidebarPanel, panelForRouteName } from "../composables/useSidebarPanel.ts"
import { createShellScope, resolveInitialWindowDescriptor } from "../services/shell-scope.ts"

export const useLayoutStore = defineStore("layout", () => {
  const hiddenWorkspaces = markRaw(createHiddenWorkspaces())
  const sidebarFolders = markRaw(createSidebarFolders())
  const initialDescriptor = resolveInitialWindowDescriptor(
    window.location.hash,
    router.currentRoute.value,
  )
  const shellScope = computed(() => createShellScope(initialDescriptor))
  const chromelessRouteDiverged = computed(() => Boolean(
    shellScope.value.chromeless
    && shellScope.value.path
    && router.currentRoute.value.path !== shellScope.value.path,
  ))

  // Per-device preferences; scoped windows keep independent transient open state so they do not mutate main preferences.
  const desktopSidebarOpen = useLocalStorage("deskfleet.sidebar-open", true)
  const scopedSidebarOpen = ref(true)
  const sidebarWidth = useLocalStorage("deskfleet.sidebar-width", 260)
  const breakpoints = useBreakpoints({ desktop: 768, split: 1024 })
  const compact = breakpoints.smaller("desktop")
  const shouldAutoOpenSplit = () => breakpoints.isGreaterOrEqual("split")
  const compactPanel = ref<"sidebar" | "details" | null>(null)
  const detailsOpenRequest = ref(0)
  const sidebarOpen = computed({
    get: () => {
      if (shellScope.value.chromeless) return false
      if (compact.value) return compactPanel.value === "sidebar"
      return shellScope.value.showGlobalNavigation ? desktopSidebarOpen.value : scopedSidebarOpen.value
    },
    set: value => {
      if (shellScope.value.chromeless) return
      if (!compact.value) {
        if (shellScope.value.showGlobalNavigation) desktopSidebarOpen.value = value
        else scopedSidebarOpen.value = value
      } else if (value) compactPanel.value = "sidebar"
      else if (compactPanel.value === "sidebar") compactPanel.value = null
    },
  })
  const detailsOpen = computed(() => compactPanel.value === "details")
  function closeCompactPanel(): void { compactPanel.value = null }
  watch(compact, closeCompactPanel)
  onScopeDispose(router.afterEach(closeCompactPanel))
  /** Machine-local destinations survive view remounts without leaking to another machine. */
  const conversationPath = usePlatformClient().target ? ref("/") : useLocalStorage("deskfleet.conversation-path", "/")
  /** The execution context a new Session uses; the last choice is remembered. */
  const sessionContext = useLocalStorage<AgentSessionContext>("deskfleet.session-context", "directory")
  /** Non-persistent filter shared in local-only mode when MachineRuntimes is absent. */
  const sidebarFilter = markRaw(createSidebarFilter())
  /** Active sidebar panel in local-only mode when MachineRuntimes is absent. */
  const sidebarPanel = markRaw(createSidebarPanel(panelForRouteName(router.currentRoute.value.name) ?? "conversations"))

  function toggleSidebar(): void {
    if (shellScope.value.chromeless) return
    sidebarOpen.value = !sidebarOpen.value
  }
  function toggleDetails(): void {
    compactPanel.value = detailsOpen.value ? null : "details"
  }
  function requestDetailsOpen(): void {
    if (compact.value) compactPanel.value = "details"
    else detailsOpenRequest.value++
  }

  function returnToScopedRoute(): void {
    const target = shellScope.value.fullPath
    if (target) void router.push(target)
  }

  return {
    compact,
    shouldAutoOpenSplit,
    closeCompactPanel,
    shellScope,
    chromelessRouteDiverged,
    returnToScopedRoute,
    sidebarOpen,
    sidebarWidth,
    detailsOpen,
    detailsOpenRequest,
    conversationPath,
    sessionContext,
    sidebarFilter,
    hiddenWorkspaces,
    sidebarFolders,
    sidebarPanel,
    toggleSidebar,
    toggleDetails,
    requestDetailsOpen,
  }
})
