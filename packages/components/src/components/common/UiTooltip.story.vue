<script setup lang="ts">
import UiButton from "./UiButton.vue"
import UiTooltip from "./UiTooltip.vue"

interface TooltipState {
  text: string
}

function initState(): TooltipState {
  return {
    text: "Runs in an isolated Git worktree branch",
  }
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/UiTooltip">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="p-8 flex items-center justify-center">
          <UiTooltip :text="state.text">
            <UiButton variant="default">Hover or focus me</UiButton>
          </UiTooltip>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.text" title="Text" />
      </template>
    </Variant>
  </Story>
</template>
