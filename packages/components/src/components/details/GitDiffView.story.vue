<script setup lang="ts">
import type { GitFileDiff } from "@deskfleet/protocol/git"
import { storyPatch } from "../../../histoire/fixtures.ts"
import GitDiffView from "./GitDiffView.vue"

interface DiffViewState {
  loading: boolean
  error: string
  connected: boolean
  viewMode: "unified" | "split"
  wrap: boolean
}

const baseDiff: GitFileDiff = {
  sessionId: "sess-1",
  repositoryId: "repo-1",
  path: "packages/components/src/components/common/UiButton.vue",
  kind: "unstaged",
  patch: storyPatch,
  binary: false,
  truncated: false,
}

const metadataAndNoNewlineDiff: GitFileDiff = {
  ...baseDiff,
  path: "scripts/release.sh",
  patch: [
    "diff --git a/scripts/release.sh b/scripts/release.sh",
    "old mode 100644",
    "new mode 100755",
    "index 1111111..2222222",
    "--- a/scripts/release.sh",
    "+++ b/scripts/release.sh",
    "@@ -1,2 +1,2 @@",
    "-#!/bin/sh",
    "+#!/usr/bin/env bash",
    " echo release",
    "\\ No newline at end of file",
  ].join("\n"),
}

const binaryDiff: GitFileDiff = {
  ...baseDiff,
  path: "apps/desktop/resources/icon.png",
  patch: "",
  binary: true,
}

function makeState(overrides: Partial<DiffViewState> = {}): DiffViewState {
  return {
    loading: false,
    error: "",
    connected: true,
    viewMode: "unified",
    wrap: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Domain/Git & File Transfer/GitDiffView">
    <Variant title="Unified Patch" :init-state="() => makeState()">
      <template #default="{ state }">
        <GitDiffView
          :diff="baseDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Split Patch" :init-state="() => makeState({ viewMode: 'split' })">
      <template #default="{ state }">
        <GitDiffView
          :diff="baseDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Wrapped Patch" :init-state="() => makeState({ wrap: true })">
      <template #default="{ state }">
        <GitDiffView
          :diff="baseDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Metadata And No Newline" :init-state="() => makeState()">
      <template #default="{ state }">
        <GitDiffView
          :diff="metadataAndNoNewlineDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant title="Binary File Diff" :init-state="() => makeState()">
      <template #default="{ state }">
        <GitDiffView
          :diff="binaryDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>

    <Variant
      title="Disconnected With Error"
      :init-state="() => makeState({ connected: false, error: 'Git diff RPC timed out after 10000ms' })"
    >
      <template #default="{ state }">
        <GitDiffView
          :diff="baseDiff"
          :loading="state.loading"
          :error="state.error || null"
          :connected="state.connected"
          :view-mode="state.viewMode"
          :wrap="state.wrap"
        />
      </template>
      <template #controls="{ state }">
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstText v-model="state.error" title="Error" />
        <HstCheckbox v-model="state.connected" title="Connected" />
        <HstSelect v-model="state.viewMode" title="View Mode" :options="['unified', 'split']" />
        <HstCheckbox v-model="state.wrap" title="Wrap" />
      </template>
    </Variant>
  </Story>
</template>
