<script setup lang="ts">
import type { Vue3StorySetupApi } from "@histoire/plugin-vue"
import ConfirmDelete from "./ConfirmDelete.vue"

interface ConfirmDeleteState {
  label: string
  question: string
  disabled: boolean
}

function initState(): ConfirmDeleteState {
  return {
    label: "Delete Workspace",
    question: "Remove deskfleet-monorepo from this machine's catalog? Existing files on disk will not be deleted.",
    disabled: false,
  }
}

async function remove(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 300))
}

function expandConfirmation({ hooks }: Vue3StorySetupApi): void {
  hooks.onMounted(() => {
    document.querySelector<HTMLButtonElement>("button")?.click()
  })
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/ConfirmDelete">
    <Variant title="Default Collapsed" :init-state="initState">
      <template #default="{ state }">
        <ConfirmDelete
          :label="state.label"
          :question="state.question"
          :disabled="state.disabled"
          :remove="remove"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstTextarea v-model="state.question" title="Question" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant title="Expanded Confirmation" :init-state="initState" :setup-app="expandConfirmation" auto-props-disabled>
      <template #default="{ state }">
        <ConfirmDelete
          :label="state.label"
          :question="state.question"
          :disabled="state.disabled"
          :remove="remove"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstTextarea v-model="state.question" title="Question" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
