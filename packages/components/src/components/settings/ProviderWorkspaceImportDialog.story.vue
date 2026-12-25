<script setup lang="ts">
import type { AgentProviderConfig } from "@deskfleet/protocol/provider"
import ProviderWorkspaceImportDialog from "./ProviderWorkspaceImportDialog.vue"

const provider: AgentProviderConfig = {
  id: "codex-work",
  name: "Codex",
  template: "codex",
  env: {},
}
</script>

<template>
  <Story title="Settings/ProviderWorkspaceImportDialog" auto-props-disabled>
    <Variant title="Default">
      <ProviderWorkspaceImportDialog :provider="provider" machine-name="MacBook Pro" />
    </Variant>
  </Story>
</template>
