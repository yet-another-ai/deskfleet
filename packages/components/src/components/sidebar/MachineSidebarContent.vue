<script setup lang="ts">
import { whenever } from "@vueuse/core"
import { onMounted } from "vue"
import { useFleetStore } from "../../stores/fleet.ts"
import { useTerminalsStore } from "../../stores/terminals.ts"
import MachineSection from "./MachineSection.vue"

const fleet = useFleetStore()
const terminals = useTerminalsStore()
whenever(() => fleet.localDesktopTarget.online, () => { void terminals.refresh() })
onMounted(() => {
  if (fleet.catalog || fleet.catalogLoading || fleet.catalogError) return
  fleet.refreshViews()
})
</script>

<template>
  <p v-if="fleet.catalogError" role="alert" class="mx-2.5 mb-3 break-words text-xs text-ui-danger">{{ fleet.catalogError }}</p>
  <MachineSection v-for="machine in fleet.machines" :key="machine.id" :machine="machine" />
</template>
