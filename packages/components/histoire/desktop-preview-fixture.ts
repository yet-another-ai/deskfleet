import type { CentralApi, Machine } from "@deskfleet/client/central"
import type { DesktopCapabilities } from "@deskfleet/client/desktop-media"
import type { LocalChannelEvent, LocalChannelsApi } from "@deskfleet/client/local-channels"
import { MUX_PROFILE } from "@deskfleet/protocol/mux"
import { provide } from "vue"
import { platformClientKey, usePlatformClient } from "../src/composables/usePlatformClient.ts"

export const desktopPreviewMachines: Machine[] = [
  { id: "machine-1", teamId: "team-1", name: "MacBook Pro (Studio)", originId: "origin-1", localMachineId: "local-1", online: true, capabilities: { desktop: true, mux: MUX_PROFILE, muxServer: MUX_PROFILE, desktopPreview: "jpeg-v1" } },
  { id: "fixture-studio", teamId: "team-1", name: "Studio Mac", originId: "fixture", localMachineId: "2", online: true, capabilities: { desktop: true, mux: MUX_PROFILE, muxServer: MUX_PROFILE, desktopPreview: "jpeg-v1" } },
  { id: "fixture-offline", teamId: "team-1", name: "Test laptop", originId: "fixture", localMachineId: "3", online: false, capabilities: { desktop: true, mux: MUX_PROFILE, muxServer: MUX_PROFILE, desktopPreview: "jpeg-v1" } },
  { id: "fixture-headless", teamId: "team-1", name: "Linux runner", originId: "fixture", localMachineId: "4", online: true, capabilities: { desktop: false } },
]

/** Generate the same sample screens locally for every preview request. */
function drawScreen(machineId: string) {
  const canvas = document.createElement("canvas")
  canvas.width = 320; canvas.height = 180
  const context = canvas.getContext("2d")!
  context.fillStyle = machineId === "machine-1" ? "#111827" : "#233b4b"
  context.fillRect(0, 0, 320, 180)
  context.fillStyle = "#334155"; context.fillRect(0, 0, 320, 20)
  context.fillStyle = "#cbd5e1"; context.font = "9px monospace"
  context.fillText("STORY FIXTURE · GENERATED SCREEN", 10, 13)
  context.fillStyle = "#94a3b8"; context.fillText("~/workspace/deskfleet", 14, 41)
  context.fillStyle = "#e2e8f0"; context.fillText("$ mise run check", 14, 61)
  context.fillStyle = "#4ade80"
  ;["✓ TypeScript checks passed", "✓ Renderer tests passed", "✓ Native capture ready"].forEach((line, index) => context.fillText(line, 14, 83 + index * 18))
  context.fillStyle = "#94a3b8"; context.fillText(new Date().toLocaleTimeString(), 14, 161)
  return canvas
}

export function desktopPreviewCentral(base: CentralApi): { central: CentralApi; dispose(): void } {
  const listeners = new Set<(event: LocalChannelEvent) => void>()
  const connections = new Map<string, string>()
  const muxChannels: LocalChannelsApi = {
    onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    async open({ connectionId, machineId }) { connections.set(connectionId, machineId) },
    async close(connectionId) { connections.delete(connectionId) },
    async send(connectionId, request) {
      if (request === "next") await new Promise(resolve => setTimeout(resolve, 1000))
      const machineId = connections.get(connectionId)
      if (!machineId) return
      const jpeg = await new Promise<Blob | null>(resolve => drawScreen(machineId).toBlob(resolve, "image/jpeg"))
      if (!jpeg) throw new Error("JPEG encoding unavailable")
      const data = new Uint8Array(await jpeg.arrayBuffer())
      for (const listener of listeners) listener({ connectionId, kind: "message", data })
    },
  }
  provide(platformClientKey, { ...usePlatformClient(), muxChannels })
  const central: CentralApi = {
    ...base,
    machines: async () => desktopPreviewMachines,
    rpc: async <T>(_teamId: string, machineId: string) => ({ audio: false, displays: (machineId === "machine-1" ? [1, 2] : [1]).map(id => ({ id, width: 1920, height: 1080, refreshRateHz: 60, codecs: [] })) } satisfies DesktopCapabilities) as T,
  }
  return { central, dispose: () => { connections.clear(); listeners.clear() } }
}
