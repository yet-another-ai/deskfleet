import type { WindowsDesktopServiceState } from "@deskfleet/client/windows-desktop-service"
import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { nextTick, onMounted, provide, useTemplateRef } from "vue"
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

const meta = {
  title: "Navigation/Windows desktop service update",
  args: { mode: "available" as StoryMode },
  render: args => ({
    components: { WindowsDesktopServiceNotice },
    setup() {
      const host = usePlatformClient()
      const container = useTemplateRef<HTMLElement>("container")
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
            if (args.mode === "updating") return new Promise<WindowsDesktopServiceState>(() => {})
            if (args.mode === "error") throw new Error("Administrator approval was cancelled")
            await new Promise(resolve => setTimeout(resolve, 1_200))
            for (const listener of listeners) listener(upToDate)
            return upToDate
          },
        },
      })
      if (args.mode === "updating" || args.mode === "error") {
        onMounted(async () => {
          await nextTick()
          await new Promise(resolve => setTimeout(resolve, 20))
          container.value?.querySelector<HTMLButtonElement>("[data-windows-service-update-action]")?.click()
        })
      }
      return {}
    },
    template: `<aside ref="container" class="w-[260px] border border-ui-border bg-ui-sidebar pt-2"><WindowsDesktopServiceNotice /></aside>`,
  }),
} satisfies Meta<{ mode: StoryMode }>
export default meta
type Story = StoryObj<typeof meta>

export const ElevationRequired: Story = {}
export const Updating: Story = { args: { mode: "updating" } }
export const Failed: Story = { args: { mode: "error" } }
