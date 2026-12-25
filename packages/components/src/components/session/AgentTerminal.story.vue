<script setup lang="ts">
import AgentTerminal from "./AgentTerminal.vue"
</script>

<template>
  <Story title="Domain/Terminal/AgentTerminal">
    <Variant title="Running Terminal">
      <AgentTerminal terminal-id="term-1" />
    </Variant>

    <Variant title="Exited Terminal">
      <AgentTerminal terminal-id="term-2" />
    </Variant>
  </Story>
</template>
