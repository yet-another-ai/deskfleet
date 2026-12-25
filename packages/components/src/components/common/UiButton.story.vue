<script setup lang="ts">
import { Copy, PanelLeft, Plus, Settings, Sparkles, Trash2 } from "@lucide/vue"
import UiButton from "./UiButton.vue"

interface ButtonState {
  variant: "default" | "primary" | "danger" | "ghost"
  size: "default" | "sm" | "icon"
  type: "button" | "submit" | "reset"
  label: string
  placeholder: boolean
  disabled: boolean
  loading: boolean
}

function initState(): ButtonState {
  return {
    variant: "default",
    size: "default",
    type: "button",
    label: "",
    placeholder: false,
    disabled: false,
    loading: false,
  }
}
</script>

<template>
  <Story title="Foundational/Inputs & Actions/UiButton">
    <Variant title="Default" :init-state="initState">
      <template #default="{ state }">
        <UiButton
          :variant="state.variant"
          :size="state.size"
          :type="state.type"
          :label="state.label || undefined"
          :placeholder="state.placeholder"
          :disabled="state.disabled"
          :loading="state.loading"
        >
          Button Label
        </UiButton>
      </template>
      <template #controls="{ state }">
        <HstSelect v-model="state.variant" title="Variant" :options="['default', 'primary', 'danger', 'ghost']" />
        <HstSelect v-model="state.size" title="Size" :options="['default', 'sm', 'icon']" />
        <HstSelect v-model="state.type" title="Type" :options="['button', 'submit', 'reset']" />
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.placeholder" title="Placeholder" />
        <HstCheckbox v-model="state.disabled" title="Disabled" />
        <HstCheckbox v-model="state.loading" title="Loading" />
      </template>
    </Variant>

    <Variant title="All Variants Showcase" auto-props-disabled>
      <div class="flex flex-col gap-4">
        <div class="flex flex-wrap items-center gap-3">
          <UiButton variant="default">Default</UiButton>
          <UiButton variant="primary"><Sparkles :size="14" /> Primary</UiButton>
          <UiButton variant="danger"><Trash2 :size="14" /> Danger</UiButton>
          <UiButton variant="ghost">Ghost</UiButton>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <UiButton size="sm" variant="default">Small Default</UiButton>
          <UiButton size="sm" variant="primary">Small Primary</UiButton>
          <UiButton size="icon" variant="default" label="Add"><Plus :size="15" /></UiButton>
          <UiButton variant="primary" loading>Loading</UiButton>
          <UiButton variant="default" disabled>Disabled</UiButton>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <UiButton class="rounded-lg [corner-shape:round]" variant="default">Rounded Default</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" variant="primary"><Sparkles :size="14" /> Rounded Primary</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" variant="danger"><Trash2 :size="14" /> Rounded Danger</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" variant="ghost">Rounded Ghost</UiButton>
        </div>
        <div class="flex flex-wrap items-center gap-3">
          <UiButton class="rounded-lg [corner-shape:round]" size="sm" variant="default">Rounded Small Default</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" size="sm" variant="primary">Rounded Small Primary</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" size="icon" variant="default" label="Add"><Plus :size="15" /></UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" variant="primary" loading>Rounded Loading</UiButton>
          <UiButton class="rounded-lg [corner-shape:round]" variant="default" disabled>Rounded Disabled</UiButton>
        </div>
      </div>
    </Variant>

    <Variant title="Icon Toolbar Cluster" auto-props-disabled>
      <div class="inline-flex items-center gap-1 rounded-lg border border-ui-border bg-ui-surface p-1">
        <UiButton variant="ghost" size="icon" label="Toggle sidebar"><PanelLeft :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <UiButton variant="ghost" size="icon" label="New session"><Plus :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <UiButton variant="ghost" size="icon" label="Copy link"><Copy :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <UiButton variant="ghost" size="icon" label="Settings" placeholder><Settings :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
        <UiButton variant="ghost" size="icon" label="Delete" disabled><Trash2 :size="16" :stroke-width="1.75" aria-hidden="true" /></UiButton>
      </div>
    </Variant>
  </Story>
</template>
