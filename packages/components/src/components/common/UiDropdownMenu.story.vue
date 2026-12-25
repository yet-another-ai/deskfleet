<script setup lang="ts">
import { ChevronDown, Ellipsis, FolderGit2, Plus, Settings, Trash2 } from "@lucide/vue"
import UiDropdownMenu from "./UiDropdownMenu.vue"
import { UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator, UiMenuSub } from "./ui-menu.ts"

interface DropdownState {
  label: string
  disabled: boolean
  triggerVariant: "button" | "icon" | "row"
  side: "top" | "bottom" | "left" | "right"
  align: "start" | "center" | "end"
  menuClass: string
  scrollable: boolean
  selectedBranch: string
  autoFetch: boolean
}

function makeState(overrides: Partial<DropdownState> = {}): DropdownState {
  return {
    label: "Workspace actions",
    disabled: false,
    triggerVariant: "row",
    side: "bottom",
    align: "start",
    menuClass: "min-w-56 w-[var(--reka-dropdown-menu-trigger-width)]",
    scrollable: true,
    selectedBranch: "main",
    autoFetch: true,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/UiDropdownMenu">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-64">
          <UiDropdownMenu
            :label="state.label"
            :disabled="state.disabled"
            :trigger-variant="state.triggerVariant"
            :side="state.side"
            :align="state.align"
            :menu-class="state.menuClass"
            :scrollable="state.scrollable"
          >
            <template #trigger>
              <FolderGit2 :size="16" class="shrink-0 text-ui-text-muted" />
              <span class="min-w-0 flex-1 truncate font-medium">deskfleet-monorepo</span>
              <ChevronDown :size="14" class="shrink-0 text-ui-text-muted" />
            </template>
            <UiMenuLabel>Base branch</UiMenuLabel>
            <UiMenuRadioGroup v-model="state.selectedBranch">
              <UiMenuRadioItem value="main">main</UiMenuRadioItem>
              <UiMenuRadioItem value="develop">develop</UiMenuRadioItem>
            </UiMenuRadioGroup>
            <UiMenuSeparator />
            <UiMenuCheckboxItem v-model:checked="state.autoFetch">Auto-fetch origin</UiMenuCheckboxItem>
            <UiMenuSub label="Switch branch" :summary="state.selectedBranch">
              <UiMenuRadioGroup v-model="state.selectedBranch">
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
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstSelect v-model="state.triggerVariant" title="Trigger Variant" :options="['button', 'icon', 'row']" />
        <HstSelect v-model="state.side" title="Side" :options="['top', 'bottom', 'left', 'right']" />
        <HstSelect v-model="state.align" title="Align" :options="['start', 'center', 'end']" />
        <HstCheckbox v-model="state.scrollable" title="Scrollable" />
      </template>
    </Variant>

    <Variant
      title="Icon Button"
      :init-state="() => makeState({ label: 'More actions', triggerVariant: 'icon', align: 'end', menuClass: 'w-48', scrollable: false })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <UiDropdownMenu
          :label="state.label"
          :disabled="state.disabled"
          :trigger-variant="state.triggerVariant"
          :side="state.side"
          :align="state.align"
          :menu-class="state.menuClass"
          :scrollable="state.scrollable"
        >
          <template #trigger>
            <Ellipsis :size="16" aria-hidden="true" />
          </template>
          <UiMenuItem :icon="Plus">New Session</UiMenuItem>
          <UiMenuItem :icon="Settings">Settings</UiMenuItem>
          <UiMenuSeparator />
          <UiMenuItem :icon="Trash2" danger>Delete</UiMenuItem>
        </UiDropdownMenu>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstSelect v-model="state.side" title="Side" :options="['top', 'bottom', 'left', 'right']" />
        <HstSelect v-model="state.align" title="Align" :options="['start', 'center', 'end']" />
        <HstCheckbox v-model="state.scrollable" title="Scrollable" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-64">
          <UiDropdownMenu
            :label="state.label"
            :disabled="state.disabled"
            :trigger-variant="state.triggerVariant"
            :side="state.side"
            :align="state.align"
            :menu-class="state.menuClass"
            :scrollable="state.scrollable"
          >
            <template #trigger>
              <FolderGit2 :size="16" class="shrink-0 text-ui-text-muted" />
              <span class="min-w-0 flex-1 truncate font-medium">deskfleet-monorepo</span>
              <ChevronDown :size="14" class="shrink-0 text-ui-text-muted" />
            </template>
            <UiMenuLabel>Base branch</UiMenuLabel>
            <UiMenuRadioGroup v-model="state.selectedBranch">
              <UiMenuRadioItem value="main">main</UiMenuRadioItem>
              <UiMenuRadioItem value="develop">develop</UiMenuRadioItem>
            </UiMenuRadioGroup>
            <UiMenuSeparator />
            <UiMenuCheckboxItem v-model:checked="state.autoFetch">Auto-fetch origin</UiMenuCheckboxItem>
            <UiMenuSub label="Switch branch" :summary="state.selectedBranch">
              <UiMenuRadioGroup v-model="state.selectedBranch">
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
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstSelect v-model="state.triggerVariant" title="Trigger Variant" :options="['button', 'icon', 'row']" />
        <HstSelect v-model="state.side" title="Side" :options="['top', 'bottom', 'left', 'right']" />
        <HstSelect v-model="state.align" title="Align" :options="['start', 'center', 'end']" />
        <HstCheckbox v-model="state.scrollable" title="Scrollable" />
      </template>
    </Variant>
  </Story>
</template>
