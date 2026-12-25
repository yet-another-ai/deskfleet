<script setup lang="ts">
import { getClient } from "@deskfleet/client/platform"
import type { SystemStatus } from "@deskfleet/client/system"
import { defineComponent, h, provide, type PropType } from "vue"
import { storySystemStatus } from "../../../histoire/fixtures.ts"
import { platformClientKey } from "../../composables/usePlatformClient.ts"
import SystemStatusPanel from "./SystemStatusPanel.vue"

const dischargingBattery: NonNullable<SystemStatus["battery"]> = {
  percent: 24.5,
  state: "discharging",
}

const SystemStatusHarness = defineComponent({
  name: "SystemStatusHarness",
  props: {
    machineName: {
      type: String,
      default: "Build server",
    },
    online: {
      type: Boolean,
      default: true,
    },
    active: {
      type: Boolean,
      default: true,
    },
    battery: {
      type: Object as PropType<SystemStatus["battery"]>,
      default: undefined,
    },
    maxWidth: {
      type: String,
      default: "1000px",
    },
  },
  setup(props) {
    const status: SystemStatus = {
      ...storySystemStatus,
      battery: props.battery,
      sampledAt: Date.now(),
    }
    provide(platformClientKey, {
      ...getClient(),
      system: { status: async () => ({ ...status, sampledAt: Date.now() }) },
    })
    return () => h(
      "div",
      { class: "mx-auto w-full", style: { maxWidth: props.maxWidth } },
      [
        h(SystemStatusPanel, {
          machineId: "build-machine",
          machineName: props.machineName,
          online: props.online,
          active: props.active,
        }),
      ],
    )
  },
})
</script>

<template>
  <Story title="Features/Remote control/System status" auto-props-disabled>
    <Variant title="Charging">
      <SystemStatusHarness :battery="storySystemStatus.battery" />
    </Variant>

    <Variant title="Without Battery">
      <SystemStatusHarness :battery="undefined" />
    </Variant>

    <Variant title="Discharging Narrow">
      <SystemStatusHarness :battery="dischargingBattery" machine-name="Laptop" max-width="360px" />
    </Variant>
  </Story>
</template>
