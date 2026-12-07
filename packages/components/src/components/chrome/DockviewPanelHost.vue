<script setup lang="ts">
import { whenever } from "@vueuse/core"
import type { DockviewPanelApi } from "dockview-vue"
import { ref } from "vue"
import { useDockviewPanelVisible } from "../../composables/useDockviewPanelVisible.ts"

const props = defineProps<{ panelApi: DockviewPanelApi }>()
const visible = useDockviewPanelVisible(() => props.panelApi)
const activated = ref(visible.value)
if (!activated.value) {
  whenever(visible, () => { activated.value = true }, { once: true })
}
</script>

<template>
  <slot :visible="visible" :activated="activated" :panel-api="panelApi" />
</template>
