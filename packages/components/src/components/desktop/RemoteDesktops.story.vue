<script setup lang="ts">
import { computed, defineComponent, h, onMounted, onScopeDispose, provide, ref, watch } from "vue"
import { useRouter } from "vue-router"
import { desktopPreviewCentral, desktopPreviewMachines } from "../../../histoire/desktop-preview-fixture.ts"
import { accountSessionKey, useAccountSession } from "../../composables/useAccountSession.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import RemoteDesktopsView from "../../views/RemoteDesktopsView.vue"
import AppSidebar from "../sidebar/AppSidebar.vue"

interface OverviewState {
  narrow: boolean
  empty: boolean
}

const RemoteDesktopsHarness = defineComponent({
  name: "RemoteDesktopsHarness",
  props: {
    narrow: { type: Boolean, default: false },
    empty: { type: Boolean, default: false },
  },
  setup(props) {
    const account = useAccountSession()!
    const router = useRouter()
    const layout = useLayoutStore()
    const fixture = desktopPreviewCentral(account.central)
    const previousSidebar = layout.sidebarOpen
    const previousPath = router.currentRoute.value.fullPath
    layout.sidebarOpen = !props.narrow
    watch(
      () => props.narrow,
      narrow => {
        layout.sidebarOpen = !narrow
      },
    )
    provide(accountSessionKey, {
      ...account,
      central: fixture.central,
      machines: computed(() => (props.empty ? [] : desktopPreviewMachines)),
      teamId: ref("team-1"),
      localMachineId: computed(() => undefined),
      refreshMachines: async () => {},
      openMachineRoute: () => {},
    })
    onMounted(() => {
      void router.replace({ name: "remote-desktops" })
    })
    onScopeDispose(() => {
      fixture.dispose()
      layout.sidebarOpen = previousSidebar
      void router.replace(previousPath)
    })
    return () =>
      h(
        "div",
        {
          class: "flex overflow-hidden border border-ui-border bg-ui-canvas",
          style: {
            height: "calc(100vh - 32px)",
            width: props.narrow ? "min(100%, 390px)" : "100%",
          },
        },
        [
          !props.narrow ? h(AppSidebar) : null,
          h("main", { class: "flex min-h-0 min-w-0 flex-1 flex-col" }, [h(RemoteDesktopsView)]),
        ],
      )
  },
})

function makeState(overrides: Partial<OverviewState> = {}): OverviewState {
  return {
    narrow: false,
    empty: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Features/Remote desktop/Overview" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="All Displays" :init-state="() => makeState()">
      <template #default="{ state }">
        <RemoteDesktopsHarness :narrow="state.narrow" :empty="state.empty" />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.narrow" title="Narrow" />
        <HstCheckbox v-model="state.empty" title="Empty" />
      </template>
    </Variant>

    <Variant title="Narrow" :init-state="() => makeState({ narrow: true })">
      <template #default="{ state }">
        <RemoteDesktopsHarness :narrow="state.narrow" :empty="state.empty" />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.narrow" title="Narrow" />
        <HstCheckbox v-model="state.empty" title="Empty" />
      </template>
    </Variant>

    <Variant title="Empty" :init-state="() => makeState({ empty: true })">
      <template #default="{ state }">
        <RemoteDesktopsHarness :narrow="state.narrow" :empty="state.empty" />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.narrow" title="Narrow" />
        <HstCheckbox v-model="state.empty" title="Empty" />
      </template>
    </Variant>
  </Story>
</template>
