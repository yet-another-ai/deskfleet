<script setup lang="ts">
import ResourcePath from "./ResourcePath.vue"

interface ResourcePathState {
  segmentsText: string
}

function initState(): ResourcePathState {
  return {
    segmentsText: "MacBook Pro (Studio), deskfleet-monorepo, feat/story",
  }
}

function parseSegments(text: string): string[] {
  return text
    .split(",")
    .map(segment => segment.trim())
    .filter(Boolean)
}
</script>

<template>
  <Story title="Foundational/Layout & Chrome/ResourcePath">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="text-sm font-medium">
          <span>Active Session Title</span>
          <ResourcePath :segments="parseSegments(state.segmentsText)" />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.segmentsText" title="Segments (comma-separated)" />
      </template>
    </Variant>
  </Story>
</template>
