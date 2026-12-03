import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { Copy, Ellipsis, Pencil, Pin, Trash2 } from "@lucide/vue"
import { ref } from "vue"
import UiButton from "./UiButton.vue"
import UiContextMenu from "./UiContextMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "./ui-menu.ts"

const meta = {
  title: "Foundational/Dialogs & Overlays/UiContextMenu",
  component: UiContextMenu,
  tags: ["autodocs"],
  args: { label: "Item actions", disabled: false, menuClass: "w-48", touchLongPress: true, preventOutsideDismiss: false },
  render: (args) => ({
    components: { UiContextMenu, UiMenuItem, UiMenuSeparator },
    setup: () => ({ args, lastAction: ref("None yet"), Copy, Pin, Pencil, Trash2 }),
    template: `
      <div class="flex flex-col gap-3">
        <UiContextMenu v-bind="args">
          <button type="button" class="flex w-72 cursor-context-menu items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-left text-sm hover:bg-ui-hover">
            <span class="truncate font-medium">deskfleet-monorepo</span>
            <span class="text-xs text-ui-text-muted">Right-click or Shift+F10</span>
          </button>
          <template #menu>
            <UiMenuItem :icon="Copy" @select="lastAction = 'Copied reference'">Copy reference</UiMenuItem>
            <UiMenuItem :icon="Pin" @select="lastAction = 'Pinned item'">Pin item</UiMenuItem>
            <UiMenuItem :icon="Pencil" disabled @select="lastAction = 'Renamed'">Rename</UiMenuItem>
            <UiMenuSeparator />
            <UiMenuItem :icon="Trash2" danger @select="lastAction = 'Deleted'">Delete</UiMenuItem>
          </template>
        </UiContextMenu>
        <p class="m-0 text-xs text-ui-text-muted">Last action: {{ lastAction }}</p>
      </div>
    `,
  }),
} satisfies Meta<typeof UiContextMenu>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const WithActionButton: Story = {
  render: (args) => ({
    components: { UiContextMenu, UiMenuItem, UiMenuSeparator, UiButton, Ellipsis },
    setup: () => ({ args, lastAction: ref("None yet"), Copy, Pencil, Trash2 }),
    template: `
      <div class="flex flex-col gap-3">
        <UiContextMenu v-bind="args">
          <template #default="{ openActions }">
            <div class="flex w-72 items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-1.5 text-sm">
              <span class="truncate font-medium">Studio MacBook Pro</span>
              <UiButton type="button" variant="ghost" size="icon" label="Open item actions" @click="openActions"><Ellipsis :size="15" aria-hidden="true" /></UiButton>
            </div>
          </template>
          <template #menu>
            <UiMenuItem :icon="Copy" @select="lastAction = 'Copied reference'">Copy reference</UiMenuItem>
            <UiMenuItem :icon="Pencil" @select="lastAction = 'Renamed'">Rename</UiMenuItem>
            <UiMenuSeparator />
            <UiMenuItem :icon="Trash2" danger @select="lastAction = 'Deleted'">Delete</UiMenuItem>
          </template>
        </UiContextMenu>
        <p class="m-0 text-xs text-ui-text-muted">Last action: {{ lastAction }}</p>
      </div>
    `,
  }),
}

export const SelectableTextPane: Story = {
  args: { label: "Document actions", menuClass: "w-52", touchLongPress: false },
}
