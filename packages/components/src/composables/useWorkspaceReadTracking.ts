import { useDocumentVisibility, useResizeObserver } from "@vueuse/core"
import { computed, nextTick, onBeforeUnmount, watch, type ComputedRef, type Ref, type WritableComputedRef } from "vue"
import { useRoute } from "vue-router"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { extractSaVisibleMarkers, type SuperSnapshot, type SuperTicket, type SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import type { useWorkspaceAgentSummary } from "./useWorkspaceAgentSummary.ts"

export interface WorkspaceReadTrackingOptions {
  api: () => NonNullable<DeskfleetDesktopApi["superAgent"]>
  workspaceId: () => SuperWorkspaceId
  snapshot: Ref<SuperSnapshot | undefined>
  viewport: ComputedRef<HTMLElement | null | undefined>
  transcript: ComputedRef<HTMLElement | undefined>
  focusedTicket: ComputedRef<SuperTicket | undefined>
  stickToBottom: WritableComputedRef<boolean>
  targetMachineId: () => string
  accountMachineId: () => string | undefined
  saSummaryStore: ReturnType<typeof useWorkspaceAgentSummary>
}

export function useWorkspaceReadTracking(options: WorkspaceReadTrackingOptions) {
  const route = useRoute()
  const docVisibility = useDocumentVisibility()
  const seenViewportMessageIds = new Set<string>()
  let readObserver: IntersectionObserver | undefined
  let disposed = false

  const saVisibleMarkers = computed(() =>
    options.snapshot.value ? extractSaVisibleMarkers(options.snapshot.value.messages, options.snapshot.value.tickets) : [],
  )

  const pageActiveAndVisible = computed(() => {
    if (disposed || docVisibility.value === "hidden") return false
    const accountMachineId = options.accountMachineId()
    if (accountMachineId && accountMachineId !== options.targetMachineId()) return false
    if (route.name === "session") return false
    const wsId = options.workspaceId()
    if (wsId !== null && route.name === "workspace-agent" && typeof route.params.workspaceId === "string" && route.params.workspaceId !== wsId) {
      return false
    }
    return true
  })

  function advanceReadFromSeen(): void {
    if (options.focusedTicket.value || !pageActiveAndVisible.value || !options.snapshot.value || !saVisibleMarkers.value.length) return
    let highest: (typeof saVisibleMarkers.value)[number] | undefined
    const seenErrorKeys: string[] = []
    for (const marker of saVisibleMarkers.value) {
      if (!seenViewportMessageIds.has(marker.messageId)) continue
      if (!highest || marker.order >= highest.order) highest = marker
      if (marker.kind === "error") seenErrorKeys.push(marker.key)
    }
    if (!highest) return
    void options.saSummaryStore.markVisibleSeen(options.targetMachineId(), options.workspaceId(), {
      key: highest.key,
      order: highest.order,
      messageId: highest.messageId,
      ...(highest.createdAt ? { createdAt: highest.createdAt } : {}),
    }, seenErrorKeys, options.api())
  }

  function scanViewportRead(): void {
    if (options.focusedTicket.value || !pageActiveAndVisible.value || !options.snapshot.value || !saVisibleMarkers.value.length) return
    const vp = options.viewport.value
    const root = options.transcript.value
    if (!vp || !root) return
    const vpRect = vp.getBoundingClientRect()
    const hasRealViewport = vpRect.height > 0 || vp.clientHeight > 0
    let added = false
    for (const marker of saVisibleMarkers.value) {
      const el = root.querySelector<HTMLElement>(`[data-super-message="${CSS.escape(marker.messageId)}"]`)
      if (!el) continue
      if (hasRealViewport) {
        const rect = el.getBoundingClientRect()
        const vpTop = vpRect.height > 0 ? vpRect.top : 0
        const vpBottom = vpRect.height > 0 ? vpRect.bottom : vp.clientHeight
        const intersects = rect.height > 0 ? (rect.bottom > vpTop && rect.top < vpBottom) : (rect.top >= vpTop && rect.top <= vpBottom)
        if (intersects && !seenViewportMessageIds.has(marker.messageId)) {
          seenViewportMessageIds.add(marker.messageId)
          added = true
        }
      } else if (options.stickToBottom.value && !seenViewportMessageIds.has(marker.messageId)) {
        seenViewportMessageIds.add(marker.messageId)
        added = true
      }
    }
    if (added || seenViewportMessageIds.size) advanceReadFromSeen()
  }

  function rebindReadObserver(): void {
    readObserver?.disconnect()
    readObserver = undefined
    if (!pageActiveAndVisible.value || typeof IntersectionObserver === "undefined") return
    const vp = options.viewport.value
    const root = options.transcript.value
    if (!vp || !root || !saVisibleMarkers.value.length) return
    readObserver = new IntersectionObserver(entries => {
      if (!pageActiveAndVisible.value) return
      let changed = false
      for (const entry of entries) {
        if (!entry.isIntersecting) continue
        const id = (entry.target as HTMLElement).dataset.superMessage
        if (id && !seenViewportMessageIds.has(id)) {
          seenViewportMessageIds.add(id)
          changed = true
        }
      }
      if (changed) advanceReadFromSeen()
    }, { root: vp, threshold: 0.01 })
    for (const marker of saVisibleMarkers.value) {
      const el = root.querySelector<HTMLElement>(`[data-super-message="${CSS.escape(marker.messageId)}"]`)
      if (el) readObserver.observe(el)
    }
  }

  function resetReadTracking(): void {
    seenViewportMessageIds.clear()
    readObserver?.disconnect()
    readObserver = undefined
  }

  watch(
    [() => saVisibleMarkers.value.map(m => `${m.key}:${m.order}`).join(","), pageActiveAndVisible, options.viewport],
    async () => {
      await nextTick()
      rebindReadObserver()
      scanViewportRead()
    },
    { flush: "post", immediate: true },
  )

  useResizeObserver(options.transcript, () => { scanViewportRead() })

  onBeforeUnmount(() => {
    disposed = true
    readObserver?.disconnect()
    readObserver = undefined
  })

  return { scanViewportRead, resetReadTracking }
}
