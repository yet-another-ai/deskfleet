<script setup lang="ts">
import type { LocalApplication } from "@deskfleet/client/applications"
import ApplicationIcon from "./ApplicationIcon.vue"

const defaultApplication: LocalApplication = {
  id: "vscode",
  name: "Visual Studio Code",
  kind: "editor",
}

const sampleApplications: LocalApplication[] = [
  defaultApplication,
  { id: "cursor", name: "Cursor", kind: "editor" },
  { id: "zed", name: "Zed", kind: "editor" },
  { id: "xcode", name: "Xcode", kind: "editor" },
  { id: "terminal", name: "Terminal", kind: "terminal" },
  { id: "finder", name: "Finder", kind: "fileManager" },
  { id: "custom-ide", name: "Custom IDE", kind: "editor" },
]
</script>

<template>
  <Story title="Foundational/Display & Badges/ApplicationIcon">
    <Variant title="Default">
      <ApplicationIcon :application="defaultApplication" />
    </Variant>

    <Variant title="All Applications Showcase" auto-props-disabled>
      <div class="flex flex-wrap items-center gap-5">
        <div
          v-for="app in sampleApplications"
          :key="app.id"
          class="flex items-center gap-2 rounded-lg border border-ui-border bg-ui-surface px-3 py-1.5 text-sm"
        >
          <ApplicationIcon :application="app" />
          <span>{{ app.name }}</span>
        </div>
      </div>
    </Variant>
  </Story>
</template>
