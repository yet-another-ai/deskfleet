<script setup lang="ts">
import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import { defineComponent, h, nextTick, onMounted, provide, ref, type PropType } from "vue"
import { platformClientKey, usePlatformClient } from "../../composables/usePlatformClient.ts"
import WindowsDesktopServiceNotice from "./WindowsDesktopServiceNotice.vue"

type StoryMode = "available" | "updating" | "error"

const needsElevation: WindowsDesktopServiceState = {
  available: true,
  installed: true,
  running: true,
  maintenanceInstalled: false,
  updateAvailable: true,
  silentUpdateAvailable: false,
}

const upToDate: WindowsDesktopServiceState = {
  available: true,
  installed: true,
  running: true,
  maintenanceInstalled: true,
  updateAvailable: false,
  silentUpdateAvailable: false,
}

const WindowsServiceHarness = defineComponent({
  name: "WindowsServiceHarness",
  props: {
    mode: {
      type: String as PropType<StoryMode>,
      required: true,
    },
  },
  setup(props) {
    const host = usePlatformClient()
    const container = ref<HTMLElement | null>(null)
    const listeners = new Set<(state: WindowsDesktopServiceState) => void>()
    provide(platformClientKey, {
      ...host,
      platform: "win32",
      windowsDesktopService: {
        get: async () => needsElevation,
        setEnabled: async () => upToDate,
        onChanged(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        async update() {
          if (props.mode === "updating") return new Promise<WindowsDesktopServiceState>(() => {})
          if (props.mode === "error") throw new Error("Administrator approval was cancelled")
          await new Promise(resolve => setTimeout(resolve, 1_200))
          for (const listener of listeners) listener(upToDate)
          return upToDate
        },
      },
    })
    if (props.mode === "updating" || props.mode === "error") {
      onMounted(async () => {
        await nextTick()
        await new Promise(resolve => setTimeout(resolve, 20))
        container.value?.querySelector<HTMLButtonElement>("[data-windows-service-update-action]")?.click()
      })
    }
    return () => h(
      "aside",
      { ref: container, class: "w-[260px] border border-ui-border bg-ui-sidebar pt-2" },
      [h(WindowsDesktopServiceNotice)],
    )
  },
})
</script>

<template>
  <Story title="Navigation/Windows desktop service update" auto-props-disabled>
    <Variant title="Elevation Required">
      <WindowsServiceHarness mode="available" />
    </Variant>

    <Variant title="Updating">
      <WindowsServiceHarness mode="updating" />
    </Variant>

    <Variant title="Failed">
      <WindowsServiceHarness mode="error" />
    </Variant>
  </Story>
</template>
