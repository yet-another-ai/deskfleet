<script setup lang="ts">
import type { PreviewSource } from "../../services/preview.ts"
import PreviewViewer from "./PreviewViewer.vue"

const flowchartCode = `flowchart LR
  Client["Desktop Client"] --> Peer["WebRTC DataChannel"]
  Peer --> Daemon["Local Daemon"]
  Daemon --> ACP["Agent Provider (ACP)"]
  Daemon --> Git["Git Worktree"]`

const source: PreviewSource = {
  sessionId: "sess-1",
  entryId: "message-5",
  itemId: "mermaid-0",
}
</script>

<template>
  <Story title="Domain/Markdown & Diagrams/MermaidPreview">
    <Variant title="Default">
      <PreviewViewer kind="mermaid" :text="flowchartCode" mode="inline" :source="source" />
    </Variant>
  </Story>
</template>
