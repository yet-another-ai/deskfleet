<script setup lang="ts">
import SessionContextMenu from "./SessionContextMenu.vue"
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/SessionContextMenu" auto-props-disabled>
    <Variant title="Active Session">
      <SessionContextMenu
        session-id="sess-1"
        machine-id="machine-1"
        title="Add Story for UI components"
        context="worktree"
        archive-state="active"
        :disabled="false"
      >
        <button
          type="button"
          class="flex w-72 cursor-context-menu items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-left text-sm hover:bg-ui-hover"
        >
          <span class="truncate font-medium">Add Story for UI components</span>
          <span class="text-xs text-ui-text-muted">Right-click me</span>
        </button>
      </SessionContextMenu>
    </Variant>

    <Variant title="Archived Session">
      <SessionContextMenu
        session-id="sess-2"
        machine-id="machine-1"
        title="Refactor WebRTC signaling channel"
        context="worktree"
        archive-state="archived"
        :disabled="false"
      >
        <button
          type="button"
          class="flex w-72 cursor-context-menu items-center justify-between rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-left text-sm hover:bg-ui-hover"
        >
          <span class="truncate font-medium">Refactor WebRTC signaling channel</span>
          <span class="text-xs text-ui-text-muted">Right-click me</span>
        </button>
      </SessionContextMenu>
    </Variant>
  </Story>
</template>
