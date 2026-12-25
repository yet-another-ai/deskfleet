<script setup lang="ts">
import TerminalSurface from "./TerminalSurface.vue"

const ansiBanner = [
  "\x1b[1;34mDeskFleet Terminal Surface\x1b[0m",
  "\x1b[32m✓\x1b[0m Built @deskfleet/components in 412ms",
  "\x1b[33m!\x1b[0m Watching packages/components/src for changes...",
  "",
  "ada@studio-macbook deskfleet % ",
].join("\n")

interface TerminalState {
  banner: string
  interactive: boolean
  scrollback: number
}

function initState(): TerminalState {
  return {
    banner: ansiBanner,
    interactive: true,
    scrollback: 5_000,
  }
}
</script>

<template>
  <Story title="Domain/Terminal/TerminalSurface">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="h-72 overflow-hidden rounded-lg border border-ui-border bg-ui-terminal">
          <TerminalSurface
            :banner="state.banner"
            :interactive="state.interactive"
            :scrollback="state.scrollback"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstTextarea v-model="state.banner" title="Banner" />
        <HstCheckbox v-model="state.interactive" title="Interactive" />
        <HstNumber v-model="state.scrollback" title="Scrollback" />
      </template>
    </Variant>
  </Story>
</template>
