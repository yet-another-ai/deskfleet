<script setup lang="ts">
import { defineComponent, h, ref } from "vue"
import type { DesktopPointerMode } from "../../composables/useDesktopTouch.ts"
import DesktopMobileControls from "./DesktopMobileControls.vue"

interface MobileControlsState {
  width: number
  height: number
}

const MobileControlsStage = defineComponent({
  name: "MobileControlsStage",
  props: {
    width: { type: Number, required: true },
    height: { type: Number, required: true },
  },
  setup(props) {
    const stage = ref<HTMLElement | null>(null)
    const mode = ref<DesktopPointerMode>("absolute")
    const send = () => true
    return () =>
      h(
        "div",
        {
          ref: stage,
          class: "relative overflow-hidden rounded-xl bg-ui-desktop text-ui-text",
          style: {
            width: `${props.width}px`,
            maxWidth: "100%",
            height: `${props.height}px`,
          },
        },
        [
          h(
            "div",
            {
              class: "absolute inset-x-4 top-32 rounded-lg border border-ui-border bg-ui-surface p-4 font-mono text-sm",
            },
            [
              "$ deskfleet",
              h("br"),
              h("span", { class: "text-ui-text-muted" }, "Remote desktop preview"),
            ],
          ),
          h(
            "div",
            {
              class: "absolute top-3 right-3 max-w-[calc(100%-1.5rem)] rounded-xl border border-ui-border bg-ui-surface p-1 shadow-ui-popover",
            },
            [
              h(DesktopMobileControls, {
                modelValue: mode.value,
                "onUpdate:modelValue": (value: DesktopPointerMode) => {
                  mode.value = value
                },
                stage: stage.value,
                enabled: true,
                platform: "linux",
                send,
              }),
            ],
          ),
        ],
      )
  },
})

function makeState(width: number, height: number): MobileControlsState {
  return { width, height }
}
</script>

<template>
  <Story title="Features/Remote desktop/Mobile controls" auto-props-disabled>
    <Variant title="Phone" :init-state="() => makeState(390, 700)">
      <template #default="{ state }">
        <MobileControlsStage :width="state.width" :height="state.height" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.width" title="Width" />
        <HstNumber v-model="state.height" title="Height" />
      </template>
    </Variant>

    <Variant title="Tablet" :init-state="() => makeState(900, 600)">
      <template #default="{ state }">
        <MobileControlsStage :width="state.width" :height="state.height" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.width" title="Width" />
        <HstNumber v-model="state.height" title="Height" />
      </template>
    </Variant>

    <Variant title="Landscape" :init-state="() => makeState(700, 330)">
      <template #default="{ state }">
        <MobileControlsStage :width="state.width" :height="state.height" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.width" title="Width" />
        <HstNumber v-model="state.height" title="Height" />
      </template>
    </Variant>
  </Story>
</template>
