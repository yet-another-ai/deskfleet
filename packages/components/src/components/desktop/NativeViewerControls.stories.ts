import type { Meta, StoryObj } from "@storybook/vue3-vite"
import { computed } from "vue"
import NshViewerCanvas from "../../../.storybook/nsh-viewer/NshViewerCanvas.vue"
import {
  createSnapshot,
  type Quality,
  type Status,
  type VideoRotation,
} from "../../../.storybook/nsh-viewer/nsh-viewer.ts"

interface Args {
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

const meta = {
  title: "Features/Remote desktop/Native viewer controls (NSH)",
  argTypes: {
    status: { control: "select", options: ["connected", "connecting", "starting", "disconnected", "error"] },
    platform: { control: "select", options: ["darwin", "win32", "linux"] },
    rotation: { control: "select", options: ["0", "90", "180", "270"] },
    quality: { control: "select", options: ["good", "fair", "poor", "waiting"] },
  },
  args: {
    width: 960, height: 580, mobile: false, canDrawer: false, drawer: false, status: "connected", platform: "darwin",
    control: true, paused: false, inputError: "", error: "", rotation: "0",
    keyboardOpen: false, inputSecure: false, composingText: "", zoom: 1,
    fps: 60, bitrateMbps: 8.4, quality: "good",
  },
  render: (args, { globals }) => ({
    components: { NshViewerCanvas },
    setup() {
      const snapshot = computed(() => {
        const theme = globals.theme === "dark" || globals.theme === "light" ? globals.theme : null
        const locale = typeof globals.locale === "string" ? globals.locale : null
        return createSnapshot(
          {
            mobile: args.mobile, canDrawer: args.canDrawer, drawer: args.drawer, paused: args.paused, rotation: args.rotation,
            keyboardOpen: args.keyboardOpen, inputSecure: args.inputSecure, composingText: args.composingText,
            dark: theme === "dark", insets: args.mobile ? [0, 12, 0, 16] : [0, 0, 0, 0],
            ui: {
              status: args.status, platform: args.platform, control: args.control,
              inputError: args.inputError || null, error: args.error || null,
              secureAttention: args.platform === "win32", theme, locale,
            },
          },
          {
            live: args.status === "connected" && args.quality !== "waiting",
            fps: args.fps, bitrateBps: Math.round(args.bitrateMbps * 1_000_000), quality: args.quality,
            packetLoss: args.quality === "poor" ? 0.032 : 0, jitterMs: args.quality === "poor" ? 24.5 : 1.8,
          },
          args.zoom,
        )
      })
      return { args, snapshot }
    },
    template: `<NshViewerCanvas :snapshot="snapshot" :width="args.width" :height="args.height" />`,
  }),
} satisfies Meta<Args>

export default meta
type Story = StoryObj<typeof meta>

export const DesktopConnected: Story = {}
export const DesktopPausedAndWarning: Story = {
  args: { paused: true, inputError: "Accessibility permission required", fps: 28, bitrateMbps: 2.1, quality: "poor" },
}
export const DesktopViewOnly: Story = { args: { control: false } }
export const MobilePhone: Story = { args: { width: 390, height: 700, mobile: true, canDrawer: true, platform: "linux", zoom: 1.35 } }
export const MobileInputBar: Story = {
  args: { width: 390, height: 700, mobile: true, canDrawer: true, keyboardOpen: true, composingText: "git status --short" },
}
export const Connecting: Story = { args: { status: "connecting", quality: "waiting" } }
export const ConnectionError: Story = {
  args: { status: "error", error: "ICE connection timed out after 15s", quality: "waiting" },
}
