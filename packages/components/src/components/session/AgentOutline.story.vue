<script setup lang="ts">
import AgentOutline from "./AgentOutline.vue"

interface OutlineState {
  preview: boolean
  rgb: boolean
  maxWidth: number
  decayMs: number
  active: string
}

function initState(): OutlineState {
  return {
    preview: false,
    rgb: false,
    maxWidth: 48,
    decayMs: 140,
    active: "",
  }
}
</script>

<template>
  <Story title="Domain/Agent Session/AgentOutline">
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <AgentOutline
          :preview="state.preview"
          :rgb="state.rgb"
          :max-width="state.maxWidth"
          :decay-ms="state.decayMs"
          :active="state.active || undefined"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.preview" title="Preview" />
        <HstCheckbox v-model="state.rgb" title="RGB" />
        <HstNumber v-model="state.maxWidth" title="Max Width" :min="6" />
        <HstNumber v-model="state.decayMs" title="Decay (ms)" :min="0" />
        <HstText v-model="state.active" title="Active" />
      </template>
    </Variant>
  </Story>
</template>
