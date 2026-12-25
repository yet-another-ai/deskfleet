<script setup lang="ts">
import ConfirmDialog from "./ConfirmDialog.vue"
import UiButton from "./UiButton.vue"

interface ConfirmDialogState {
  open: boolean
  title: string
  description: string
  confirmLabel: string
  tone: "danger" | "primary"
}

function makeState(overrides: Partial<ConfirmDialogState> = {}): ConfirmDialogState {
  return {
    open: true,
    title: "Delete workspace?",
    description: "Removing this workspace deletes its catalog binding, but leaves files on disk intact.",
    confirmLabel: "Delete Workspace",
    tone: "danger",
    ...overrides,
  }
}

async function confirmAction(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 350))
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/ConfirmDialog">
    <Variant title="Danger Confirmation" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div>
          <UiButton :variant="state.tone" @click="state.open = true">
            Open Confirm Dialog
          </UiButton>
          <ConfirmDialog
            v-if="state.open"
            :title="state.title"
            :description="state.description"
            :confirm-label="state.confirmLabel"
            :tone="state.tone"
            :confirm="confirmAction"
            @close="state.open = false"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.title" title="Title" />
        <HstTextarea v-model="state.description" title="Description" />
        <HstText v-model="state.confirmLabel" title="Confirm Label" />
        <HstSelect v-model="state.tone" title="Tone" :options="['danger', 'primary']" />
      </template>
    </Variant>

    <Variant
      title="Primary Confirmation"
      :init-state="() => makeState({
        title: 'Archive completed session?',
        description: 'Archived sessions move out of the active sidebar list and can be restored anytime.',
        confirmLabel: 'Archive Session',
        tone: 'primary',
      })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div>
          <UiButton :variant="state.tone" @click="state.open = true">
            Open Confirm Dialog
          </UiButton>
          <ConfirmDialog
            v-if="state.open"
            :title="state.title"
            :description="state.description"
            :confirm-label="state.confirmLabel"
            :tone="state.tone"
            :confirm="confirmAction"
            @close="state.open = false"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.title" title="Title" />
        <HstTextarea v-model="state.description" title="Description" />
        <HstText v-model="state.confirmLabel" title="Confirm Label" />
        <HstSelect v-model="state.tone" title="Tone" :options="['danger', 'primary']" />
      </template>
    </Variant>
  </Story>
</template>
