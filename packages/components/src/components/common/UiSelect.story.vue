<script setup lang="ts">
import UiSelect from "./UiSelect.vue"

interface SelectState {
  modelValue: string
  searchable: boolean
  placeholder: string
  disabled: boolean
  required: boolean
  name: string
}

const sampleOptions = [
  { value: "claude-sonnet-4-5", label: "Claude Sonnet 4.5" },
  { value: "claude-opus-4-5", label: "Claude Opus 4.5" },
  { value: "gpt-5-codex", label: "GPT-5 Codex" },
  { value: "gemini-2.5-pro", label: "Gemini 2.5 Pro", disabled: true },
]

function makeState(overrides: Partial<SelectState> = {}): SelectState {
  return {
    modelValue: "claude-sonnet-4-5",
    searchable: false,
    placeholder: "Select a model...",
    disabled: false,
    required: false,
    name: "model",
    ...overrides,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiSelect">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-72 flex flex-col gap-2">
          <UiSelect
            v-model="state.modelValue"
            :options="sampleOptions"
            :searchable="state.searchable"
            :placeholder="state.placeholder"
            :disabled="state.disabled"
            :required="state.required"
            :name="state.name"
          />
          <span class="text-xs text-ui-text-muted">Selected: {{ state.modelValue || "(none)" }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.modelValue" title="Value" />
        <HstCheckbox v-model="state.searchable" title="Searchable" />
        <HstText v-model="state.placeholder" title="Placeholder" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
        <HstText v-model="state.name" title="Name" />
      </template>
    </Variant>

    <Variant
      title="Searchable Combobox"
      :init-state="() => makeState({ searchable: true, placeholder: 'Search models...' })"
      auto-props-disabled
    >
      <template #default="{ state }">
        <div class="w-72 flex flex-col gap-2">
          <UiSelect
            v-model="state.modelValue"
            :options="sampleOptions"
            :searchable="state.searchable"
            :placeholder="state.placeholder"
            :disabled="state.disabled"
            :required="state.required"
            :name="state.name"
          />
          <span class="text-xs text-ui-text-muted">Selected: {{ state.modelValue || "(none)" }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.modelValue" title="Value" />
        <HstCheckbox v-model="state.searchable" title="Searchable" />
        <HstText v-model="state.placeholder" title="Placeholder" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
        <HstText v-model="state.name" title="Name" />
      </template>
    </Variant>

    <Variant title="Disabled" :init-state="() => makeState({ disabled: true })" auto-props-disabled>
      <template #default="{ state }">
        <div class="w-72 flex flex-col gap-2">
          <UiSelect
            v-model="state.modelValue"
            :options="sampleOptions"
            :searchable="state.searchable"
            :placeholder="state.placeholder"
            :disabled="state.disabled"
            :required="state.required"
            :name="state.name"
          />
          <span class="text-xs text-ui-text-muted">Selected: {{ state.modelValue || "(none)" }}</span>
        </div>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.modelValue" title="Value" />
        <HstCheckbox v-model="state.searchable" title="Searchable" />
        <HstText v-model="state.placeholder" title="Placeholder" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.required" title="Required" />
        <HstText v-model="state.name" title="Name" />
      </template>
    </Variant>
  </Story>
</template>
