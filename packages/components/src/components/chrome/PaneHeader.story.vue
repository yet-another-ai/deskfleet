<script setup lang="ts">
import { defineComponent, h, onScopeDispose } from "vue"
import { useLayoutStore } from "../../stores/layout.ts"
import UiButton from "../common/UiButton.vue"
import PaneHeader from "./PaneHeader.vue"
import ResourcePath from "./ResourcePath.vue"

const PaneHeaderHarness = defineComponent({
  name: "PaneHeaderHarness",
  props: {
    sidebarOpen: { type: Boolean, required: true },
    showActions: { type: Boolean, default: false },
  },
  setup(props) {
    const layout = useLayoutStore()
    const previousSidebarOpen = layout.sidebarOpen
    layout.sidebarOpen = props.sidebarOpen
    onScopeDispose(() => {
      layout.sidebarOpen = previousSidebarOpen
    })
    return () =>
      h("div", { class: "rounded-lg border border-ui-border bg-ui-surface" }, [
        h(
          PaneHeader,
          null,
          props.showActions
            ? {
                default: () => [
                  h("span", "Add Story for UI components"),
                  h(ResourcePath, { segments: ["MacBook Pro (Studio)", "deskfleet-monorepo"] }),
                ],
                actions: () => h(UiButton, { size: "sm", variant: "default" }, () => "Share"),
              }
            : {
                default: () => [
                  h("span", "Add Story for UI components"),
                  h(ResourcePath, { segments: ["MacBook Pro (Studio)", "deskfleet-monorepo"] }),
                ],
              },
        ),
      ])
  },
})
</script>

<template>
  <Story title="Foundational/Layout & Chrome/PaneHeader" auto-props-disabled>
    <Variant title="Default">
      <PaneHeaderHarness :sidebar-open="true" show-actions />
    </Variant>

    <Variant title="Sidebar Collapsed With Window Toolbar">
      <PaneHeaderHarness :sidebar-open="false" />
    </Variant>
  </Story>
</template>
