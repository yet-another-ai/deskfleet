import type { Meta, StoryObj } from "@storybook/vue3-vite"
import type { FileTransfer, TransferMiniApi } from "@deskfleet/client/files"
import { storybookFileTransfers } from "../../../.storybook/storybook-fixtures.ts"
import FileTransferMiniWindow from "./FileTransferMiniWindow.vue"

function miniApi(transfers: FileTransfer[]): TransferMiniApi {
  return {
    transfers: async () => structuredClone(transfers),
    cancel: async () => {},
    retry: async () => {},
    setCollapsed: async () => {},
    close: async () => {},
    onChanged: () => () => {},
  }
}

const failedTransfers: FileTransfer[] = [
  ...storybookFileTransfers,
  {
    id: "tr-4",
    name: "node_modules",
    kind: "directory",
    source: { target: { kind: "machine", machineId: "machine-1", teamId: "team-1" }, path: "/workspace/deskfleet/node_modules" },
    destination: { target: { kind: "local" }, path: "/Users/ada/Downloads/node_modules" },
    state: "failed",
    transferredBytes: 1_048_576,
    totalBytes: 104_857_600,
    bytesPerSecond: 0,
    error: "Connection lost while copying node_modules/.cache",
  },
]

const preparing: FileTransfer = {
  ...storybookFileTransfers[0]!,
  state: "preparing",
  transferredBytes: 0,
  totalBytes: null,
  bytesPerSecond: 0,
}

const meta = {
  title: "Domain/Git & File Transfer/FileTransferMiniWindow",
  component: FileTransferMiniWindow,
  tags: ["autodocs"],
  args: { api: miniApi(storybookFileTransfers) },
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof FileTransferMiniWindow>

export default meta
type Story = StoryObj<typeof meta>

const windowTemplate = `<div class="flex min-h-screen items-center justify-center bg-ui-canvas p-6"><div class="h-[272px] w-[360px] overflow-hidden"><FileTransferMiniWindow v-bind="args" /></div></div>`

export const ActiveQueue: Story = {
  args: { api: miniApi(storybookFileTransfers) },
  render: args => ({ components: { FileTransferMiniWindow }, setup: () => ({ args }), template: windowTemplate }),
}

export const Preparing: Story = {
  args: { api: miniApi([preparing]) },
  render: args => ({ components: { FileTransferMiniWindow }, setup: () => ({ args }), template: windowTemplate }),
}

export const WithFailures: Story = {
  args: { api: miniApi(failedTransfers) },
  render: args => ({ components: { FileTransferMiniWindow }, setup: () => ({ args }), template: windowTemplate }),
}

export const Empty: Story = {
  args: { api: miniApi([]) },
  render: args => ({ components: { FileTransferMiniWindow }, setup: () => ({ args }), template: windowTemplate }),
}
