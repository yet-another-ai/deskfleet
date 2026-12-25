<script setup lang="ts">
import SettingsRow from "./SettingsRow.vue"
import UiButton from "../common/UiButton.vue"
import UiSwitch from "../common/UiSwitch.vue"

interface RowState {
  label: string
  labelId: string
  descriptionId: string
  checked: boolean
}

function initState(): RowState {
  return {
    label: "Keep computer awake",
    labelId: "row-label",
    descriptionId: "row-desc",
    checked: true,
  }
}
</script>

<template>
  <Story title="Foundational/Layout & Chrome/SettingsRow" auto-props-disabled>
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <div class="ui-card">
          <SettingsRow :label="state.label" :label-id="state.labelId" :description-id="state.descriptionId">
            <template #description>Prevent the system from sleeping while an agent session is actively running.</template>
            <UiSwitch v-model="state.checked" :aria-labelledby="state.labelId" :aria-describedby="state.descriptionId" />
          </SettingsRow>
          <SettingsRow label="Worktree directory" label-id="wt-label" description-id="wt-desc">
            <template #description>Default directory where isolated session worktrees are created.</template>
            <UiButton type="button">Choose Folder…</UiButton>
          </SettingsRow>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
      </template>
    </Variant>
  </Story>
</template>
