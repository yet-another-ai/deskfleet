<script setup lang="ts">
import { Copy, Ellipsis, Pencil, Pin, Trash2 } from "@lucide/vue"
import UiButton from "./UiButton.vue"
import UiContextMenu from "./UiContextMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "./ui-menu.ts"

interface ContextMenuState {
  label: string
  disabled: boolean
  menuClass: string
  touchLongPress: boolean
  preventOutsideDismiss: boolean
  lastAction: string
}

function makeState(overrides: Partial<ContextMenuState> = {}): ContextMenuState {
  return {
    label: "Item actions",
    disabled: false,
    menuClass: "w-48",
    touchLongPress: true,
    preventOutsideDismiss: false,
    lastAction: "None yet",
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/UiContextMenu">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col gap-3">
          <UiContextMenu
            :label="state.label"
            :disabled="state.disabled"
            :menu-class="state.menuClass"
            :touch-long-press="state.touchLongPress"
            :prevent-outside-dismiss="state.preventOutsideDismiss"
          >
            <button type="button" class="flex w-72 cursor-context-menu items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-left text-sm hover:bg-ui-hover">
              <span class="truncate font-medium">deskfleet-monorepo</span>
              <span class="text-xs text-ui-text-muted">Right-click or Shift+F10</span>
            </button>
            <template #menu>
              <UiMenuItem :icon="Copy" @select="state.lastAction = 'Copied reference'">Copy reference</UiMenuItem>
              <UiMenuItem :icon="Pin" @select="state.lastAction = 'Pinned item'">Pin item</UiMenuItem>
              <UiMenuItem :icon="Pencil" disabled @select="state.lastAction = 'Renamed'">Rename</UiMenuItem>
              <UiMenuSeparator />
              <UiMenuItem :icon="Trash2" danger @select="state.lastAction = 'Deleted'">Delete</UiMenuItem>
            </template>
          </UiContextMenu>
          <p class="m-0 text-xs text-ui-text-muted">Last action: {{ state.lastAction }}</p>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstText v-model="state.menuClass" title="Menu Class" />
        <HstCheckbox v-model="state.touchLongPress" title="Touch Long Press" />
        <HstCheckbox v-model="state.preventOutsideDismiss" title="Prevent Outside Dismiss" />
      </template>
    </Variant>

    <Variant title="With Action Button" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex flex-col gap-3">
          <UiContextMenu
            :label="state.label"
            :disabled="state.disabled"
            :menu-class="state.menuClass"
            :touch-long-press="state.touchLongPress"
            :prevent-outside-dismiss="state.preventOutsideDismiss"
          >
            <template #default="{ openActions }">
              <div class="flex w-72 items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-1.5 text-sm">
                <span class="truncate font-medium">Studio MacBook Pro</span>
                <UiButton type="button" variant="ghost" size="icon" label="Open item actions" @click="openActions">
                  <Ellipsis :size="15" aria-hidden="true" />
                </UiButton>
              </div>
            </template>
            <template #menu>
              <UiMenuItem :icon="Copy" @select="state.lastAction = 'Copied reference'">Copy reference</UiMenuItem>
              <UiMenuItem :icon="Pencil" @select="state.lastAction = 'Renamed'">Rename</UiMenuItem>
              <UiMenuSeparator />
              <UiMenuItem :icon="Trash2" danger @select="state.lastAction = 'Deleted'">Delete</UiMenuItem>
            </template>
          </UiContextMenu>
          <p class="m-0 text-xs text-ui-text-muted">Last action: {{ state.lastAction }}</p>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstText v-model="state.menuClass" title="Menu Class" />
        <HstCheckbox v-model="state.touchLongPress" title="Touch Long Press" />
        <HstCheckbox v-model="state.preventOutsideDismiss" title="Prevent Outside Dismiss" />
      </template>
    </Variant>

    <Variant
      title="Selectable Text Pane"
      :init-state="() => makeState({ label: 'Document actions', menuClass: 'w-52', touchLongPress: false })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="flex flex-col gap-3">
          <UiContextMenu
            :label="state.label"
            :disabled="state.disabled"
            :menu-class="state.menuClass"
            :touch-long-press="state.touchLongPress"
            :prevent-outside-dismiss="state.preventOutsideDismiss"
          >
            <button type="button" class="flex w-72 cursor-context-menu items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-left text-sm hover:bg-ui-hover">
              <span class="truncate font-medium">deskfleet-monorepo</span>
              <span class="text-xs text-ui-text-muted">Right-click or Shift+F10</span>
            </button>
            <template #menu>
              <UiMenuItem :icon="Copy" @select="state.lastAction = 'Copied reference'">Copy reference</UiMenuItem>
              <UiMenuItem :icon="Pin" @select="state.lastAction = 'Pinned item'">Pin item</UiMenuItem>
              <UiMenuItem :icon="Pencil" disabled @select="state.lastAction = 'Renamed'">Rename</UiMenuItem>
              <UiMenuSeparator />
              <UiMenuItem :icon="Trash2" danger @select="state.lastAction = 'Deleted'">Delete</UiMenuItem>
            </template>
          </UiContextMenu>
          <p class="m-0 text-xs text-ui-text-muted">Last action: {{ state.lastAction }}</p>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstText v-model="state.menuClass" title="Menu Class" />
        <HstCheckbox v-model="state.touchLongPress" title="Touch Long Press" />
        <HstCheckbox v-model="state.preventOutsideDismiss" title="Prevent Outside Dismiss" />
      </template>
    </Variant>
  </Story>
</template>
