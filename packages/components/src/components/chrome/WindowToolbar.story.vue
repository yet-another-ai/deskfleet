<script setup lang="ts">
import { defineComponent, h, onScopeDispose } from "vue"
import { useLayoutStore } from "../../stores/layout.ts"
import WindowToolbar from "./WindowToolbar.vue"

const WindowToolbarHarness = defineComponent({
  name: "WindowToolbarHarness",
  props: {
    sidebarOpen: { type: Boolean, required: true },
  },
  setup(props) {
    const layout = useLayoutStore()
    const previousSidebarOpen = layout.sidebarOpen
    layout.sidebarOpen = props.sidebarOpen
    onScopeDispose(() => {
      layout.sidebarOpen = previousSidebarOpen
    })
    return () =>
      h("div", { class: "flex items-center gap-4" }, [
        h(WindowToolbar),
        h(
          "span",
          { class: "text-xs text-ui-text-muted" },
          `Sidebar: ${layout.sidebarOpen ? "Open" : "Collapsed"}`,
        ),
      ])
  },
})
</script>

<template>
  <Story title="Foundational/Layout & Chrome/WindowToolbar" auto-props-disabled>
    <Variant title="Default Sidebar Open">
      <WindowToolbarHarness :sidebar-open="true" />
    </Variant>

    <Variant title="Sidebar Collapsed">
      <WindowToolbarHarness :sidebar-open="false" />
    </Variant>
  </Story>
</template>
