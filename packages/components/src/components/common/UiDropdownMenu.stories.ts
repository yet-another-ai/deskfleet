import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { ChevronDown, Ellipsis, FolderGit2, Plus, Settings, Trash2 } from "@lucide/vue"
import { ref } from "vue"
import UiDropdownMenu from "./UiDropdownMenu.vue"
import { UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator, UiMenuSub } from "./ui-menu.ts"

const meta = {
  title: "Foundational/Dialogs & Overlays/UiDropdownMenu",
  component: UiDropdownMenu,
  tags: ["autodocs"],
  args: {
    label: "Workspace actions", disabled: false, triggerVariant: "row", side: "bottom", align: "start",
    menuClass: "min-w-56 w-[var(--reka-dropdown-menu-trigger-width)]", scrollable: true,
  },
  render: (args) => ({
    components: { UiDropdownMenu, UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator, UiMenuSub, ChevronDown, FolderGit2 },
    setup: () => ({ args, selectedBranch: ref("main"), autoFetch: ref(true), Plus, Settings, Trash2 }),
    template: `
      <div class="w-64">
        <UiDropdownMenu v-bind="args">
          <template #trigger>
            <FolderGit2 :size="16" class="shrink-0 text-ui-text-muted" />
            <span class="min-w-0 flex-1 truncate font-medium">deskfleet-monorepo</span>
            <ChevronDown :size="14" class="shrink-0 text-ui-text-muted" />
          </template>
          <UiMenuLabel>Base branch</UiMenuLabel>
          <UiMenuRadioGroup v-model="selectedBranch">
            <UiMenuRadioItem value="main">main</UiMenuRadioItem>
            <UiMenuRadioItem value="develop">develop</UiMenuRadioItem>
          </UiMenuRadioGroup>
          <UiMenuSeparator />
          <UiMenuCheckboxItem v-model:checked="autoFetch">Auto-fetch origin</UiMenuCheckboxItem>
          <UiMenuSub label="Switch branch" :summary="selectedBranch">
            <UiMenuRadioGroup v-model="selectedBranch">
              <UiMenuRadioItem value="main">main</UiMenuRadioItem>
              <UiMenuRadioItem value="develop">develop</UiMenuRadioItem>
              <UiMenuRadioItem value="release" disabled-reason="Locked">release</UiMenuRadioItem>
            </UiMenuRadioGroup>
          </UiMenuSub>
          <UiMenuSeparator />
          <UiMenuItem :icon="Plus">New Session</UiMenuItem>
          <UiMenuItem :icon="Settings">Workspace Settings</UiMenuItem>
          <UiMenuSeparator />
          <UiMenuItem :icon="Trash2" danger>Remove Workspace</UiMenuItem>
        </UiDropdownMenu>
      </div>
    `,
  }),
} satisfies Meta<typeof UiDropdownMenu>

export default meta
type Story = StoryObj<typeof meta>

export const Default: Story = {}

export const IconButton: Story = {
  args: { label: "More actions", triggerVariant: "icon", align: "end", menuClass: "w-48", scrollable: false },
  render: (args) => ({
    components: { UiDropdownMenu, UiMenuItem, UiMenuSeparator, Ellipsis },
    setup: () => ({ args, Plus, Settings, Trash2 }),
    template: `
      <UiDropdownMenu v-bind="args">
        <template #trigger><Ellipsis :size="16" aria-hidden="true" /></template>
        <UiMenuItem :icon="Plus">New Session</UiMenuItem>
        <UiMenuItem :icon="Settings">Settings</UiMenuItem>
        <UiMenuSeparator />
        <UiMenuItem :icon="Trash2" danger>Delete</UiMenuItem>
      </UiDropdownMenu>
    `,
  }),
}

export const Disabled: Story = { args: { disabled: true } }
