<script setup lang="ts">
import type { RemoteControlMiniApi, RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { defineComponent, h, type PropType } from "vue"
import RemoteControlMiniWindow from "./RemoteControlMiniWindow.vue"

const knownControllerState: RemoteControlMiniState = {
  controllers: [{ peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" }],
}

const unknownControllerState: RemoteControlMiniState = {
  controllers: [{ peerId: "peer-2", userId: "user-2" }],
}

const twoDevicesState: RemoteControlMiniState = {
  controllers: [
    { peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" },
    { peerId: "peer-2", userId: "user-2", name: "Grace Hopper" },
  ],
}

const ControlIndicatorHarness = defineComponent({
  name: "ControlIndicatorHarness",
  props: {
    miniState: { type: Object as PropType<RemoteControlMiniState>, required: true },
  },
  setup(props) {
    const api: RemoteControlMiniApi = {
      state: async () => props.miniState,
      onChanged: () => () => {},
    }
    return () =>
      h("div", { class: "bg-ui-canvas p-6" }, [
        h("div", { class: "w-[352px] overflow-hidden rounded-[14px] shadow-ui-raised" }, [
          h(RemoteControlMiniWindow, { api }),
        ]),
      ])
  },
})
</script>

<template>
  <Story title="Features/Remote control/Control indicator" auto-props-disabled>
    <Variant title="Known Controller">
      <ControlIndicatorHarness :mini-state="knownControllerState" />
    </Variant>

    <Variant title="Unknown Controller">
      <ControlIndicatorHarness :mini-state="unknownControllerState" />
    </Variant>

    <Variant title="Two Devices">
      <ControlIndicatorHarness :mini-state="twoDevicesState" />
    </Variant>
  </Story>
</template>
