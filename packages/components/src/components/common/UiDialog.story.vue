<script setup lang="ts">
import { DialogDescription, DialogTitle } from "reka-ui"
import UiButton from "./UiButton.vue"
import UiDialog from "./UiDialog.vue"

interface DialogState {
  open: boolean
  preventClose: boolean
  title: string
  described: boolean
}

function initState(): DialogState {
  return {
    open: true,
    preventClose: false,
    title: "",
    described: true,
  }
}
</script>

<template>
  <Story title="Foundational/Dialogs & Overlays/UiDialog">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <div>
          <UiButton variant="primary" @click="state.open = true">Open Dialog</UiButton>
          <UiDialog
            v-model:open="state.open"
            :prevent-close="state.preventClose"
            :title="state.title || undefined"
            :described="state.described"
            class="w-[26rem]"
          >
            <DialogTitle class="ui-dialog-title">Configure Session Environment</DialogTitle>
            <DialogDescription class="ui-dialog-description">
              Choose whether this agent session executes in an isolated Git worktree or directly in the workspace directory.
            </DialogDescription>
            <div class="ui-dialog-actions">
              <UiButton type="button" :disabled="state.preventClose" @click="state.open = false">Cancel</UiButton>
              <UiButton variant="primary" type="button" @click="state.open = false">Confirm</UiButton>
            </div>
          </UiDialog>
        </div>
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.open" title="Open" />
        <HstCheckbox v-model="state.preventClose" title="Prevent Close" />
        <HstText v-model="state.title" title="Title" />
        <HstCheckbox v-model="state.described" title="Described" />
      </template>
    </Variant>
  </Story>
</template>
