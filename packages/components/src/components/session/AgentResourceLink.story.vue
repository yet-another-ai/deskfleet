<script setup lang="ts">
import AgentResourceLink from "./AgentResourceLink.vue"
</script>

<template>
  <Story title="Domain/Markdown & Diagrams/AgentResourceLink">
    <Variant title="Workspace File Resource">
      <AgentResourceLink
        uri="file:///workspace/deskfleet/packages/components/src/components/common/UiButton.vue"
        name="UiButton.vue"
      />
    </Variant>

    <Variant title="External Web URL">
      <AgentResourceLink
        uri="https://story.js.org/docs/writing-stories"
        name="Story Documentation — Writing Stories"
      />
    </Variant>
  </Story>
</template>
