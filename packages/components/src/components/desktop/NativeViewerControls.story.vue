<script setup lang="ts">
import NshViewerCanvas from "../../../histoire/nsh-viewer/NshViewerCanvas.vue"
import {
  createSnapshot,
  type BridgeSnapshot,
  type Quality,
  type Status,
  type VideoRotation,
} from "../../../histoire/nsh-viewer/nsh-viewer.ts"
import { i18n } from "../../i18n/index.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"

interface ViewerState {
  width: number
  height: number
  mobile: boolean
  canDrawer: boolean
  drawer: boolean
  status: Status
  platform: "darwin" | "win32" | "linux"
  control: boolean
  paused: boolean
  inputError: string
  error: string
  rotation: VideoRotation
  keyboardOpen: boolean
  inputSecure: boolean
  composingText: string
  zoom: number
  fps: number
  bitrateMbps: number
  quality: Quality
}

function makeState(overrides: Partial<ViewerState> = {}): ViewerState {
  return {
    width: 960,
    height: 580,
    mobile: false,
    canDrawer: false,
    drawer: false,
    status: "connected",
    platform: "darwin",
    control: true,
    paused: false,
    inputError: "",
    error: "",
    rotation: "0",
    keyboardOpen: false,
    inputSecure: false,
    composingText: "",
    zoom: 1,
    fps: 60,
    bitrateMbps: 8.4,
    quality: "good",
    ...overrides,
  }
}

function buildSnapshot(state: ViewerState): BridgeSnapshot {
  const dark = useAppearanceStore().isDark
  const theme = dark ? "dark" : "light"
  const locale = i18n.global.locale.value
  return createSnapshot(
    {
      mobile: state.mobile,
      canDrawer: state.canDrawer,
      drawer: state.drawer,
      paused: state.paused,
      rotation: state.rotation,
      keyboardOpen: state.keyboardOpen,
      inputSecure: state.inputSecure,
      composingText: state.composingText,
      dark,
      insets: state.mobile ? [0, 12, 0, 16] : [0, 0, 0, 0],
      ui: {
        status: state.status,
        platform: state.platform,
        control: state.control,
        inputError: state.inputError || null,
        error: state.error || null,
        secureAttention: state.platform === "win32",
        theme,
        locale,
      },
    },
    {
      live: state.status === "connected" && state.quality !== "waiting",
      fps: state.fps,
      bitrateBps: Math.round(state.bitrateMbps * 1_000_000),
      quality: state.quality,
      packetLoss: state.quality === "poor" ? 0.032 : 0,
      jitterMs: state.quality === "poor" ? 24.5 : 1.8,
    },
    state.zoom,
  )
}
</script>

<template>
  <Story title="Features/Remote desktop/Native viewer controls (NSH)" auto-props-disabled>
    <Variant title="Desktop Connected" :init-state="() => makeState()">
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.width" title="Width" />
        <HstNumber v-model="state.height" title="Height" />
        <HstCheckbox v-model="state.mobile" title="Mobile" />
        <HstCheckbox v-model="state.canDrawer" title="Can Drawer" />
        <HstCheckbox v-model="state.drawer" title="Drawer" />
        <HstSelect v-model="state.status" title="Status" :options="['connected', 'connecting', 'starting', 'disconnected', 'error']" />
        <HstSelect v-model="state.platform" title="Platform" :options="['darwin', 'win32', 'linux']" />
        <HstCheckbox v-model="state.control" title="Control" />
        <HstCheckbox v-model="state.paused" title="Paused" />
        <HstText v-model="state.inputError" title="Input Error" />
        <HstText v-model="state.error" title="Error" />
        <HstSelect v-model="state.rotation" title="Rotation" :options="['0', '90', '180', '270']" />
        <HstCheckbox v-model="state.keyboardOpen" title="Keyboard Open" />
        <HstCheckbox v-model="state.inputSecure" title="Input Secure" />
        <HstText v-model="state.composingText" title="Composing Text" />
        <HstNumber v-model="state.zoom" title="Zoom" :step="0.05" />
        <HstNumber v-model="state.fps" title="FPS" />
        <HstNumber v-model="state.bitrateMbps" title="Bitrate (Mbps)" :step="0.1" />
        <HstSelect v-model="state.quality" title="Quality" :options="['good', 'fair', 'poor', 'waiting']" />
      </template>
    </Variant>

    <Variant
      title="Desktop Paused And Warning"
      :init-state="() => makeState({ paused: true, inputError: 'Accessibility permission required', fps: 28, bitrateMbps: 2.1, quality: 'poor' })"
    >
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>

    <Variant title="Desktop View Only" :init-state="() => makeState({ control: false })">
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>

    <Variant
      title="Mobile Phone"
      :init-state="() => makeState({ width: 390, height: 700, mobile: true, canDrawer: true, platform: 'linux', zoom: 1.35 })"
    >
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>

    <Variant
      title="Mobile Input Bar"
      :init-state="() => makeState({ width: 390, height: 700, mobile: true, canDrawer: true, keyboardOpen: true, composingText: 'git status --short' })"
    >
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>

    <Variant title="Connecting" :init-state="() => makeState({ status: 'connecting', quality: 'waiting' })">
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>

    <Variant
      title="Connection Error"
      :init-state="() => makeState({ status: 'error', error: 'ICE connection timed out after 15s', quality: 'waiting' })"
    >
      <template #default="{ state }">
        <NshViewerCanvas :snapshot="buildSnapshot(state)" :width="state.width" :height="state.height" />
      </template>
    </Variant>
  </Story>
</template>
