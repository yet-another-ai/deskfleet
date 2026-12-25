<script setup lang="ts">
import type { FilesApi, FileTransfer } from "@deskfleet/client/files"
import { createStoryDesktopApi, storyFileTransfers } from "../../../histoire/fixtures.ts"
import FileTransferPanel from "./FileTransferPanel.vue"

const defaultTarget = { kind: "machine" as const, machineId: "machine-1", teamId: "team-1" }

const failedTransfers: FileTransfer[] = [
  ...storyFileTransfers,
  {
    id: "tr-4",
    name: "database-dump.sql",
    kind: "file",
    source: { target: { kind: "local" }, path: "/Users/ada/Backups/database-dump.sql" },
    destination: {
      target: { kind: "machine", machineId: "machine-1", teamId: "team-1" },
      path: "/workspace/deskfleet/database-dump.sql",
    },
    state: "failed",
    transferredBytes: 4_194_304,
    totalBytes: 67_108_864,
    bytesPerSecond: 0,
    error: "Remote disk quota exceeded while writing /workspace/deskfleet/database-dump.sql",
  },
  {
    id: "tr-5",
    name: "node_modules",
    kind: "directory",
    source: {
      target: { kind: "machine", machineId: "machine-1", teamId: "team-1" },
      path: "/workspace/deskfleet/node_modules",
    },
    destination: { target: { kind: "local" }, path: "/Users/ada/Downloads/node_modules" },
    state: "cancelled",
    transferredBytes: 1_048_576,
    totalBytes: 104_857_600,
    bytesPerSecond: 0,
  },
]

function createDefaultApi(): FilesApi {
  return createStoryDesktopApi().files!
}

function createEmptyQueueApi(): FilesApi {
  return {
    ...createDefaultApi(),
    transfers: async () => [],
  }
}

function createFailedQueueApi(): FilesApi {
  return {
    ...createDefaultApi(),
    transfers: async () => structuredClone(failedTransfers),
  }
}

const defaultApi = createDefaultApi()
const emptyQueueApi = createEmptyQueueApi()
const failedQueueApi = createFailedQueueApi()
</script>

<template>
  <Story title="Domain/Git & File Transfer/FileTransferPanel" auto-props-disabled>
    <Variant title="With Active Queue">
      <FileTransferPanel
        :api="defaultApi"
        :target="defaultTarget"
        machine-name="MacBook Pro (Studio)"
      />
    </Variant>

    <Variant title="Empty Queue">
      <FileTransferPanel
        :api="emptyQueueApi"
        :target="defaultTarget"
        machine-name="MacBook Pro (Studio)"
      />
    </Variant>

    <Variant title="With Failed And Cancelled Transfers">
      <FileTransferPanel
        :api="failedQueueApi"
        :target="defaultTarget"
        machine-name="Linux Build Server"
      />
    </Variant>
  </Story>
</template>
