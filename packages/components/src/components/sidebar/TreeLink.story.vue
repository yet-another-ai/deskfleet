<script setup lang="ts">
import { Archive, Bot, MonitorPlay, SquareTerminal } from "@lucide/vue"
import UiButton from "../common/UiButton.vue"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"
import TreeLink from "./TreeLink.vue"

interface TreeLinkState {
  label: string
  depth: 0 | 1 | 2
}

function initState(): TreeLinkState {
  return {
    label: "Local Control",
    depth: 0,
  }
}
</script>

<template>
  <Story title="Foundational/Layout & Chrome/TreeLink">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-64 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
          <TreeLink
            :to="{ name: 'machine-control', params: { machineId: 'machine-1' } }"
            :icon="SquareTerminal"
            :label="state.label"
            :depth="state.depth"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstSlider v-model="state.depth" title="Depth" :min="0" :max="2" :step="1" />
      </template>
    </Variant>

    <Variant title="Hierarchy And Actions Showcase" auto-props-disabled>
      <div class="w-64 p-2 flex flex-col gap-1 bg-ui-sidebar border border-ui-border rounded-lg">
        <TreeLink :to="{ name: 'machine-control', params: { machineId: 'machine-1' } }" :icon="MonitorPlay" label="Remote Control" :depth="0" />
        <TreeLink :to="{ name: 'session', params: { sessionId: 'sess-1' } }" :icon="Bot" label="Add Story for UI components" :depth="1">
          <template #trailing>
            <SessionWorkingIndicator />
          </template>
          <template #actions>
            <UiButton variant="ghost" size="icon" label="Archive session">
              <Archive :size="16" :stroke-width="1.75" aria-hidden="true" />
            </UiButton>
          </template>
        </TreeLink>
        <TreeLink :to="{ name: 'terminal', params: { terminalId: 'term-1' } }" :icon="SquareTerminal" label="zsh — deskfleet" :depth="2" />
      </div>
    </Variant>
  </Story>
</template>
