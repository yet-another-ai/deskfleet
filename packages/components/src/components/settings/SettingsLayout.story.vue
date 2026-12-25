<script setup lang="ts">
import { Bell, Bot, Code, Info, Palette, Plug, ShieldCheck, SlidersHorizontal } from "@lucide/vue"
import SettingsLayout, { type SettingsSectionItem } from "./SettingsLayout.vue"

const sections: SettingsSectionItem[] = [
  { to: { name: "settings-preferences" }, icon: SlidersHorizontal, label: "Preferences", group: "general", tone: "accent" },
  { to: { name: "settings-appearance" }, icon: Palette, label: "Appearance", value: "Dark", group: "general", tone: "violet" },
  { to: { name: "settings-notifications" }, icon: Bell, label: "Notifications", group: "general", tone: "amber" },
  { to: { name: "settings-permissions" }, icon: ShieldCheck, label: "Permissions", group: "integrations", tone: "emerald" },
  { to: { name: "settings-agents" }, icon: Bot, label: "Agents", value: "3", group: "integrations", tone: "sky" },
  { to: { name: "settings-mcp-servers" }, icon: Plug, label: "MCP Servers", group: "integrations", tone: "emerald" },
  { to: { name: "settings-developer" }, icon: Code, label: "Developer settings", group: "system", tone: "slate" },
  { to: { name: "settings-about" }, icon: Info, label: "About", group: "system", tone: "sky" },
]

interface LayoutState {
  title: string
  index: boolean
  wide: boolean
}

function makeState(overrides: Partial<LayoutState> = {}): LayoutState {
  return {
    title: "Settings",
    index: false,
    wide: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Layout & Chrome/SettingsLayout" auto-props-disabled>
    <Variant title="Default" :init-state="() => makeState()">
      <template #default="{ state }">
        <div class="h-[480px] flex border border-ui-border rounded-xl overflow-hidden bg-ui-canvas">
          <SettingsLayout
            :title="state.title"
            :sections="sections"
            :index="state.index"
            :index-route="{ name: 'settings' }"
            :wide="state.wide"
          >
            <h1 class="ui-page-title mb-4">Preferences</h1>
            <p class="text-sm text-ui-text-muted">Configure local machine behavior, startup options, and worktree storage locations.</p>
          </SettingsLayout>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.title" title="Title" />
        <HstCheckbox v-model="state.index" title="Index" />
        <HstCheckbox v-model="state.wide" title="Wide" />
      </template>
    </Variant>

    <Variant title="Mobile Index" :init-state="() => makeState({ index: true })">
      <template #default="{ state }">
        <div class="h-[480px] flex border border-ui-border rounded-xl overflow-hidden bg-ui-canvas">
          <SettingsLayout
            :title="state.title"
            :sections="sections"
            :index="state.index"
            :index-route="{ name: 'settings' }"
            :wide="state.wide"
          >
            <h1 class="ui-page-title mb-4">Preferences</h1>
            <p class="text-sm text-ui-text-muted">Configure local machine behavior, startup options, and worktree storage locations.</p>
          </SettingsLayout>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.title" title="Title" />
        <HstCheckbox v-model="state.index" title="Index" />
        <HstCheckbox v-model="state.wide" title="Wide" />
      </template>
    </Variant>
  </Story>
</template>
