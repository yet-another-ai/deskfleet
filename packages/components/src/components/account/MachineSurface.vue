<script setup lang="ts">
import { inject, onBeforeUnmount, onMounted, useTemplateRef } from "vue"
import { routerKey } from "vue-router"
import type { Machine } from "@deskfleet/client/central"
import App from "../../App.vue"
import type { AccountSession } from "../../composables/useAccountSession.ts"
import { useMachineRuntimes } from "../../composables/useMachineRuntimes.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { router as appRouter } from "../../router/index.ts"
import { resolveInitialWindowDescriptor } from "../../services/shell-scope.ts"
import { routeMachineId } from "../../services/workspace-agent-navigation.ts"

// Route views remount on selection; the account retains each machine's runtime.
const props = defineProps<{ session: AccountSession; machine: Machine }>()
const emit = defineEmits<{ ready: [machineId: string] }>()
const activeRouter = inject(routerKey, undefined) ?? appRouter
const platformClient = usePlatformClient()
const runtimes = useMachineRuntimes()!
const root = useTemplateRef<HTMLElement>("root")
let unmount: (() => void) | undefined
let disposed = false

const stopNavigation = activeRouter !== appRouter
  ? activeRouter.beforeResolve(to => {
      if (!disposed && props.session.machineId.value === props.machine.id) return props.session.syncRouteOwner(to)
    })
  : undefined

// Every store and cache is scoped to one machine so equal local IDs on two machines never meet.
onMounted(async () => {
  await activeRouter.isReady()
  if (disposed || !root.value || props.session.machineId.value !== props.machine.id) return
  const runtime = runtimes.open(props.machine)
  const route = activeRouter.currentRoute.value
  const descriptor = resolveInitialWindowDescriptor(window.location.hash, route)
  const owner = routeMachineId(route)
  // Keep explicit window descriptors in the URL until App mounts so the layout
  // store can capture chromeless/machine/workspace scope. Capacitor hosts still
  // report mobile:true in secondary scenes; stripping first would clear the hash
  // and fall back to full chrome.
  if (!descriptor) {
    if (owner) {
      const redirect = props.session.syncRouteOwner(route)
      if (props.session.machineId.value !== props.machine.id) return
      if (redirect) await activeRouter.replace(redirect)
      else if (redirect === false) await activeRouter.replace("/")
    } else if (!route.meta.fullWindow && route.name !== "super-agent" && route.name !== "new-project") {
      if (route.name === "search") {
        if (route.fullPath === "/search" && props.session.searchPath.value !== "/search") {
          await activeRouter.replace(props.session.searchPath.value)
        }
      } else if (route.name !== "remote-desktops" && route.name !== "schedules" && route.name !== "archived-sessions") {
        await activeRouter.replace("/")
      }
    }
  }
  if (disposed || !root.value || props.session.machineId.value !== props.machine.id || runtimes.opened.get(props.machine.id) !== runtime) return
  unmount = runtime.mount(App, root.value)
  if (descriptor && platformClient.mobile) {
    const current = activeRouter.currentRoute.value
    const { window: _w, team: _t, machine: _m, workspaceId: _ws, defaultWorkspace: _dw, panel: _p, panelState: _ps, panelRef: _pr, ...restQuery } = current.query
    await activeRouter.replace({ path: current.path, query: restQuery })
  }
  emit("ready", props.machine.id)
})
onBeforeUnmount(() => {
  disposed = true
  stopNavigation?.()
  unmount?.()
})
</script>

<template>
  <div ref="root" class="min-h-0 flex-1 overflow-clip" />
</template>
