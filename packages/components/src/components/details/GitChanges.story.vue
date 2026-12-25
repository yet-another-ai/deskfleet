<script setup lang="ts">
import GitChanges from "./GitChanges.vue"

interface GitChangesState {
  sessionId: string
  enabled: boolean
}

function initState(): GitChangesState {
  return {
    sessionId: "sess-1",
    enabled: true,
  }
}
</script>

<template>
  <Story title="Domain/Git & File Transfer/GitChanges">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex h-[560px] w-[880px] max-w-full overflow-hidden rounded-xl border border-ui-border bg-ui-canvas text-ui-text">
          <GitChanges :session-id="state.sessionId" :enabled="state.enabled" />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.sessionId" title="Session ID" />
        <HstCheckbox v-model="state.enabled" title="Enabled" />
      </template>
    </Variant>
  </Story>
</template>
