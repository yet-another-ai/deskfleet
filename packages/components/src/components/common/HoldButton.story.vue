<script setup lang="ts">
import HoldButton from "./HoldButton.vue"

interface HoldButtonState {
  text: string
  holdLabel: string
  variant: "default" | "primary" | "danger" | "ghost"
  holdDurationMs: number
  disabled: boolean
}

function makeState(overrides: Partial<HoldButtonState> = {}): HoldButtonState {
  return {
    text: "Delete session",
    holdLabel: "Hold to confirm",
    variant: "danger",
    holdDurationMs: 1200,
    disabled: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/HoldButton">
    <Variant title="Danger" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <HoldButton
          :text="state.text"
          :hold-label="state.holdLabel"
          :variant="state.variant"
          :hold-duration-ms="state.holdDurationMs"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.text" title="Text" />
        <HstText v-model="state.holdLabel" title="Hold Label" />
        <HstSelect v-model="state.variant" title="Variant" :options="['default', 'primary', 'danger', 'ghost']" />
        <HstNumber v-model="state.holdDurationMs" title="Hold Duration (ms)" :min="200" :max="5000" :step="100" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>

    <Variant
      title="Default"
      :init-state="() => makeState({ text: 'Reset workspace', variant: 'default' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <HoldButton
          :text="state.text"
          :hold-label="state.holdLabel"
          :variant="state.variant"
          :hold-duration-ms="state.holdDurationMs"
          :disabled="state.disabled"
        />
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.text" title="Text" />
        <HstText v-model="state.holdLabel" title="Hold Label" />
        <HstSelect v-model="state.variant" title="Variant" :options="['default', 'primary', 'danger', 'ghost']" />
        <HstNumber v-model="state.holdDurationMs" title="Hold Duration (ms)" :min="200" :max="5000" :step="100" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
      </template>
    </Variant>
  </Story>
</template>
