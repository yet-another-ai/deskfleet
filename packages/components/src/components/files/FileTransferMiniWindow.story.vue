<script setup lang="ts">
import type { FileTransfer, TransferMiniApi } from "@deskfleet/client/files"
import { storyFileTransfers } from "../../../histoire/fixtures.ts"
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
  ...storyFileTransfers,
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
  ...storyFileTransfers[0]!,
  state: "preparing",
  transferredBytes: 0,
  totalBytes: null,
  bytesPerSecond: 0,
}

const activeQueueApi = miniApi(storyFileTransfers)
const preparingApi = miniApi([preparing])
const failedApi = miniApi(failedTransfers)
const emptyApi = miniApi([])
</script>

<template>
  <Story title="Domain/Git & File Transfer/FileTransferMiniWindow" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="Active Queue">
      <div class="flex min-h-screen items-center justify-center bg-ui-canvas p-6">
        <div class="h-[272px] w-[360px] overflow-hidden">
          <FileTransferMiniWindow :api="activeQueueApi" />
        </div>
      </div>
    </Variant>

    <Variant title="Preparing">
      <div class="flex min-h-screen items-center justify-center bg-ui-canvas p-6">
        <div class="h-[272px] w-[360px] overflow-hidden">
          <FileTransferMiniWindow :api="preparingApi" />
        </div>
      </div>
    </Variant>

    <Variant title="With Failures">
      <div class="flex min-h-screen items-center justify-center bg-ui-canvas p-6">
        <div class="h-[272px] w-[360px] overflow-hidden">
          <FileTransferMiniWindow :api="failedApi" />
        </div>
      </div>
    </Variant>

    <Variant title="Empty">
      <div class="flex min-h-screen items-center justify-center bg-ui-canvas p-6">
        <div class="h-[272px] w-[360px] overflow-hidden">
          <FileTransferMiniWindow :api="emptyApi" />
        </div>
      </div>
    </Variant>
  </Story>
</template>
