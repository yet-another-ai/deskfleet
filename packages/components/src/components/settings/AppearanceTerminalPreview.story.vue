<script setup lang="ts">
import { DEFAULT_TERMINAL_FONT } from "@deskfleet/client/appearance"
import { resolveTerminalTheme } from "@deskfleet/client/terminal-theme"
import AppearanceTerminalPreview from "./AppearanceTerminalPreview.vue"

interface PreviewState {
  fontFamily: string
  ligatures: boolean
}

function initState(): PreviewState {
  return {
    fontFamily: DEFAULT_TERMINAL_FONT,
    ligatures: true,
  }
}
</script>

<template>
  <Story title="Domain/Terminal/AppearanceTerminalPreview">
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <AppearanceTerminalPreview :font-family="state.fontFamily" :ligatures="state.ligatures" />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.fontFamily" title="Font Family" />
        <HstCheckbox v-model="state.ligatures" title="Ligatures" />
      </template>
    </Variant>

    <Variant title="Solarized Light" auto-props-disabled>
      <AppearanceTerminalPreview
        :font-family="DEFAULT_TERMINAL_FONT"
        :ligatures="true"
        :theme="resolveTerminalTheme('solarized-light', {})"
      />
    </Variant>

    <Variant title="Dracula" auto-props-disabled>
      <AppearanceTerminalPreview
        :font-family="DEFAULT_TERMINAL_FONT"
        :ligatures="true"
        :theme="resolveTerminalTheme('dracula', {})"
      />
    </Variant>

    <Variant title="Catppuccin Latte" auto-props-disabled>
      <AppearanceTerminalPreview
        :font-family="DEFAULT_TERMINAL_FONT"
        :ligatures="true"
        :theme="resolveTerminalTheme('catppuccin-latte', {})"
      />
    </Variant>

    <Variant title="Catppuccin Mocha" auto-props-disabled>
      <AppearanceTerminalPreview
        :font-family="DEFAULT_TERMINAL_FONT"
        :ligatures="true"
        :theme="resolveTerminalTheme('catppuccin-mocha', {})"
      />
    </Variant>
  </Story>
</template>
