import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { RemoteControlMiniApi, RemoteControlMiniState } from "@deskfleet/client/remote-control"
import { ref } from "vue"
import RemoteControlMiniWindow from "./RemoteControlMiniWindow.vue"

const meta = {
  title: "Features/Remote control/Control indicator",
  render: args => ({
    components: { RemoteControlMiniWindow },
    setup() {
      const state = ref<RemoteControlMiniState>(args.state)
      const api: RemoteControlMiniApi = {
        state: async () => state.value,
        onChanged: () => () => {},
      }
      return { api }
    },
    template: `<div class="bg-ui-canvas p-6"><div class="w-[352px] overflow-hidden rounded-[14px] shadow-ui-raised"><RemoteControlMiniWindow :api="api" /></div></div>`,
  }),
} satisfies Meta<{ state: RemoteControlMiniState }>
export default meta
type Story = StoryObj<typeof meta>

export const KnownController: Story = {
  args: {
    state: {
      controllers: [{ peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" }],
    },
  },
}

export const UnknownController: Story = {
  args: {
    state: { controllers: [{ peerId: "peer-2", userId: "user-2" }] },
  },
}

export const TwoDevices: Story = {
  args: {
    state: {
      controllers: [
        { peerId: "peer-1", userId: "user-1", name: "Ada Lovelace", email: "ada@example.test" },
        { peerId: "peer-2", userId: "user-2", name: "Grace Hopper" },
      ],
    },
  },
}
