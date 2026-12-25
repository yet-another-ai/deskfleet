<script setup lang="ts">
import UiTimeField from "./UiTimeField.vue"

interface TimeFieldState {
  modelValue: string
  name: string
  required: boolean
  disabled: boolean
  locale: "en-US" | "zh-cmn-Hans-CN"
}

function makeState(overrides: Partial<TimeFieldState> = {}): TimeFieldState {
  return {
    modelValue: "09:30",
    name: "schedule-time",
    required: false,
    disabled: false,
    locale: "en-US",
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiTimeField">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex items-center gap-3">
          <UiTimeField
            v-model="state.modelValue"
            :name="state.name"
            :required="state.required"
            :disabled="state.disabled"
            :locale="state.locale"
          />
          <span class="text-xs font-mono text-ui-text-muted">Value: {{ state.modelValue || "(empty)" }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.modelValue" title="Value" />
        <HstText v-model="state.name" title="Name" />
        <HstCheckbox v-model="state.required" title="Required" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstSelect v-model="state.locale" title="Locale" :options="['en-US', 'zh-cmn-Hans-CN']" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ modelValue: '12:00', disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <div class="flex items-center gap-3">
          <UiTimeField
            v-model="state.modelValue"
            :name="state.name"
            :required="state.required"
            :disabled="state.disabled"
            :locale="state.locale"
          />
          <span class="text-xs font-mono text-ui-text-muted">Value: {{ state.modelValue || "(empty)" }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.modelValue" title="Value" />
        <HstText v-model="state.name" title="Name" />
        <HstCheckbox v-model="state.required" title="Required" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstSelect v-model="state.locale" title="Locale" :options="['en-US', 'zh-cmn-Hans-CN']" />
      </template>
    </Variant>
  </Story>
</template>
