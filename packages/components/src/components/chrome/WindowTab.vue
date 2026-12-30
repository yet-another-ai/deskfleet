<script lang="ts">
import { X } from "@lucide/vue"
import { defineComponent, useTemplateRef, type Component, type PropType } from "vue"
import UiTabTitle from "../common/UiTabTitle.vue"
import UiTooltip from "../common/UiTooltip.vue"

export default defineComponent({
  components: { UiTabTitle, UiTooltip, X },
  props: {
    tabId: { type: String, required: true },
    title: { type: String, required: true },
    tooltip: { type: String, required: true },
    closeLabel: { type: String, required: true },
    icon: { type: [Object, Function, String] as PropType<Component | string>, default: undefined },
    closable: Boolean,
    overflow: Boolean,
    active: { type: Boolean, default: true },
  },
  emits: { close: () => true },
  setup() {
    // Dockview dismisses an overflow row on the close button's bubbling, canceled click.
    return { closeButton: useTemplateRef<HTMLButtonElement>("closeButton") }
  },
})
</script>

<template>
  <UiTooltip :text="tooltip" :disabled="overflow">
    <div
      :class="overflow ? 'ui-menu-item group' : 'ui-tab-size group flex h-full min-w-0 items-center gap-1.5 px-2.5 text-[13px]'"
      :data-window-tab-id="tabId"
      @pointerdown.middle.prevent
      @auxclick.middle.prevent.stop="closeButton?.click()"
    >
      <component :is="icon" v-if="icon && typeof icon !== 'string'" :size="14" class="shrink-0" aria-hidden="true" />
      <span v-else class="shrink-0 text-xs font-semibold" aria-hidden="true">{{ typeof icon === 'string' ? icon : '±' }}</span>
      <UiTabTitle :class="overflow && 'flex-1'">{{ title }}</UiTabTitle>
      <button
        v-if="closable"
        ref="closeButton"
        type="button"
        class="ml-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded text-current ui-motion hover:bg-current/15 active:scale-90"
        :class="active
          ? 'can-hover:op-0 can-hover:pointer-events-none group-hover:op-100 group-hover:pointer-events-auto group-focus-within:op-100 group-focus-within:pointer-events-auto'
          : 'pointer-events-none op-0'"
        :aria-label="closeLabel"
        data-window-tab-close
        @click="overflow ? $event.preventDefault() : $event.stopPropagation(); $emit('close')"
      >
        <X :size="13" aria-hidden="true" />
      </button>
    </div>
  </UiTooltip>
</template>
