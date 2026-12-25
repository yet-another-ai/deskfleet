<script setup lang="ts">
import ProviderIcon from "./ProviderIcon.vue"

interface ProviderIconState {
  icon: string
  template: string
  size: number
}

function initState(): ProviderIconState {
  return {
    icon: "claude",
    template: "claude-code",
    size: 20,
  }
}

const iconOptions = {
  claude: "claude",
  openai: "openai",
  cursor: "cursor",
  grok: "grok",
  gemini: "gemini",
  githubcopilot: "githubcopilot",
  "": "(none)",
}

const templateOptions = {
  "claude-code": "claude-code",
  codex: "codex",
  cursor: "cursor",
  grok: "grok",
  custom: "custom",
  "": "(none)",
}
</script>

<template>
  <Story title="Foundational/Display & Badges/ProviderIcon">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <ProviderIcon
          :icon="state.icon || undefined"
          :template="state.template || undefined"
          :size="state.size"
        />
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.icon" title="Icon" :options="iconOptions" />
        <HstSelect v-model="state.template" title="Template" :options="templateOptions" />
        <HstNumber v-model="state.size" title="Size" :min="12" :max="48" :step="2" />
      </template>
    </Variant>

    <Variant title="All Providers Showcase" auto-props-disabled>
      <div class="flex flex-wrap items-center gap-6">
        <div class="flex items-center gap-2">
          <ProviderIcon icon="claude" template="claude-code" :size="20" />
          <span class="text-sm">Claude Code</span>
        </div>
        <div class="flex items-center gap-2">
          <ProviderIcon icon="openai" template="codex" :size="20" />
          <span class="text-sm">Codex</span>
        </div>
        <div class="flex items-center gap-2">
          <ProviderIcon icon="cursor" template="cursor" :size="20" />
          <span class="text-sm">Cursor</span>
        </div>
        <div class="flex items-center gap-2">
          <ProviderIcon icon="grok" template="grok" :size="20" />
          <span class="text-sm">Grok</span>
        </div>
        <div class="flex items-center gap-2">
          <ProviderIcon :size="20" />
          <span class="text-sm">Custom / Fallback</span>
        </div>
      </div>
    </Variant>
  </Story>
</template>
