<script setup lang="ts">
import type { PortForward, PortsApi } from "@deskfleet/client/ports"
import { ExternalLink, Globe, LoaderCircle, RotateCw } from "@lucide/vue"
import { useElementSize, useEventListener, useIntervalFn, useTimeoutFn, watchImmediate } from "@vueuse/core"
import { ProgressIndicator, ProgressRoot } from "reka-ui"
import { computed, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import ErrorNotice from "../../components/common/ErrorNotice.vue"
import UiButton from "../../components/common/UiButton.vue"
import { useAccountSession } from "../../composables/useAccountSession.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { portsApiKey, useOptionalPluginService, type WindowMachineTarget } from "../../sdk/index.ts"
import { useAgentSessionsStore } from "../../stores/agent-sessions.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useExternalWebPreviewForwardsStore } from "./external-forwards.ts"
import {
  clampWebPreviewDimension,
  computeWebPreviewFitScale,
  formatForwardedLoopbackUrl,
  formatWebPreviewTabTitle,
  formatWebPreviewUrl,
  parseWebPreviewInput,
  type WebPreviewTarget,
  type WebPreviewViewport,
} from "./web-preview.ts"
import WebPreviewViewportMenu from "./WebPreviewViewportMenu.vue"

const QUICK_PORTS = [3000, 5173, 8080] as const

const props = defineProps<{
  sessionId?: string
  machineId?: string
  hostMachine?: WindowMachineTarget
  ports?: PortsApi
  initialUrl?: string | null
  navigationId?: number
}>()
const emit = defineEmits<{ change: [url: string] }>()

const { t } = useI18n()
const client = usePlatformClient()
const agents = useAgentSessionsStore()
const fleet = useFleetStore()
const externalForwards = useExternalWebPreviewForwardsStore()
const injectedPorts = useOptionalPluginService(portsApiKey)

const committedTarget = ref<WebPreviewTarget | null>(props.initialUrl ? parseWebPreviewInput(props.initialUrl) : null)
const addressInput = ref(committedTarget.value ? formatWebPreviewUrl(committedTarget.value) : "")
const addressError = ref<string | null>(null)
const connectError = ref<string | null>(null)
const connecting = ref(false)
const openingExternal = ref(false)
const forward = ref<PortForward | null>(null)
let releaseCurrentForwardOwnership: ((id: string) => boolean) | undefined
let restoreCurrentForwardOwnership: ((id: string) => boolean) | undefined
const retryNonce = ref(0)
const iframeKey = ref(0)

const loadProgress = ref<number | null>(null)
const loadingPage = ref(false)
const { pause: pauseProgress, resume: startProgress } = useIntervalFn(() => {
  if (loadProgress.value !== null && loadProgress.value < 90) {
    loadProgress.value = Math.min(90, Math.round(loadProgress.value + (90 - loadProgress.value) * 0.18))
  }
}, 180, { immediate: false })
const { start: hideProgressLater, stop: cancelHideProgress } = useTimeoutFn(() => {
  loadProgress.value = null
}, 260, { immediate: false })

const viewport = ref<WebPreviewViewport>({ mode: "responsive" })
const fitToStage = ref(true)
const stageRef = useTemplateRef<HTMLElement>("stageRef")
const { width: stageWidth, height: stageHeight } = useElementSize(stageRef)
const drag = ref<{ x: number; y: number; w: number; h: number; scale: number } | null>(null)
const iframeMasked = ref(false)

function isSplitterTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".dv-sash, .ui-sash"))
}

function dismissOpenMenus(): void {
  if (!document.querySelector('[role="menu"]')) return
  // Close menus with an outside pointerdown. Do not synthesize Escape — FocusOverlay
  // and other window key handlers would treat that as a real dismiss.
  document.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }))
}

const account = useAccountSession()
const machine = computed(() =>
  props.hostMachine
    ?? (props.sessionId
      ? (fleet.findSession(props.sessionId)?.machine ?? fleet.machines[0])
      : props.machineId
        ? fleet.findMachine(props.machineId)
        : undefined),
)
const isLocalDesktop = computed(() => Boolean(machine.value?.local && client.platform !== "web"))
const sessionArchived = computed(() => {
  if (!props.sessionId) return false
  const state = agents.sessions[props.sessionId]?.archiveState ?? agents.views[props.sessionId]?.snapshot?.session.archiveState
  return state === "archiving" || state === "archived"
})
// Chromium's CSP3 parser rejects bracketed IPv6 host literals ([::1]) in frame-src, so local
// Desktop [::1] previews tunnel through 127.0.0.1:<localPort> rather than framing [::1] directly.
const useDirectLocal = computed(() => isLocalDesktop.value && committedTarget.value?.host !== "::1")
const teamId = computed(() =>
  props.hostMachine?.teamId
  ?? account?.machines.value.find(item => item.id === machine.value?.id)?.teamId
  ?? fleet.catalog?.teamId,
)
const machineOffline = computed(() => Boolean(committedTarget.value && machine.value && !machine.value.local && !machine.value.online))

const actualUrl = computed(() => {
  const target = committedTarget.value
  if (!target || !machine.value || machineOffline.value || sessionArchived.value) return undefined
  if (useDirectLocal.value) return formatWebPreviewUrl(target, true)
  return forward.value ? formatForwardedLoopbackUrl(target, forward.value.localPort, true) : undefined
})
const externalUrl = computed(() => {
  if (sessionArchived.value) return undefined
  const target = committedTarget.value
  if (isLocalDesktop.value && target && machine.value) return formatWebPreviewUrl(target, true)
  return actualUrl.value
})
const title = computed(() => formatWebPreviewTabTitle(committedTarget.value, t("webPreview.title")))
const committedLogicalUrl = computed(() => (committedTarget.value ? formatWebPreviewUrl(committedTarget.value) : ""))
const addressDirty = computed(() => addressInput.value.trim() !== committedLogicalUrl.value)
const fixedScale = computed(() => (
  viewport.value.mode === "fixed" && fitToStage.value
    ? computeWebPreviewFitScale(viewport.value.width, viewport.value.height, stageWidth.value, stageHeight.value)
    : 1
))

function finishPageLoad(): void {
  pauseProgress()
  cancelHideProgress()
  loadingPage.value = false
  if (loadProgress.value === null) return
  loadProgress.value = 100
  hideProgressLater()
}

watch([actualUrl, iframeKey], ([url]) => {
  pauseProgress()
  cancelHideProgress()
  if (!url) { loadingPage.value = false; loadProgress.value = null; return }
  loadingPage.value = true
  loadProgress.value = 18
  startProgress()
}, { immediate: true })

watchImmediate(
  [
    () => machine.value?.id,
    () => Boolean(machine.value?.online && !sessionArchived.value),
    isLocalDesktop,
    useDirectLocal,
    teamId,
    () => committedTarget.value?.host,
    () => committedTarget.value?.port,
    retryNonce,
  ],
  ([machineId, online, localDesktop, direct, resolvedTeamId, host, port], _previous, onCleanup) => {
    let cancelled = false
    let startedId: string | undefined

    forward.value = null
    connectError.value = null

    const portsApi = props.ports ?? injectedPorts
    releaseCurrentForwardOwnership = id => {
      if (cancelled || startedId !== id) return false
      startedId = undefined
      return true
    }
    restoreCurrentForwardOwnership = id => {
      if (cancelled || forward.value?.id !== id) return false
      startedId = id
      return true
    }

    onCleanup(() => {
      cancelled = true
      if (startedId) void portsApi?.stop(startedId).catch(() => {})
    })

    if (direct || !machineId || !host || !port) {
      connecting.value = false
      return
    }
    if (!online || !resolvedTeamId || !portsApi) {
      if (localDesktop && !sessionArchived.value) {
        connectError.value = t(!portsApi ? "webPreview.unavailable" : "webPreview.ipv6TunnelUnavailable")
      } else if (online && resolvedTeamId && !portsApi) {
        connectError.value = t("webPreview.unavailable")
      }
      connecting.value = false
      return
    }

    connecting.value = true
    void portsApi
      .start({ target: { teamId: resolvedTeamId, machineId }, targetHost: host, targetPort: port })
      .then(result => {
        if (cancelled) {
          void portsApi.stop(result.id).catch(() => {})
          return
        }
        startedId = result.id
        forward.value = result
        iframeKey.value++
      })
      .catch(reason => {
        if (!cancelled) connectError.value = reason instanceof Error ? reason.message : String(reason)
      })
      .finally(() => {
        if (!cancelled) connecting.value = false
      })
  },
)

useEventListener("pointermove", event => {
  if (!drag.value) return
  const s = drag.value
  viewport.value = {
    mode: "fixed",
    width: clampWebPreviewDimension(s.w + (event.clientX - s.x) / s.scale),
    height: clampWebPreviewDimension(s.h + (event.clientY - s.y) / s.scale),
  }
})
useEventListener(["pointerup", "pointercancel"], () => { drag.value = null })
useEventListener(document, "pointerdown", event => {
  if (isSplitterTarget(event.target)) iframeMasked.value = true
}, { capture: true })
useEventListener(document, ["pointerup", "pointercancel"], () => { iframeMasked.value = false }, { capture: true })
useEventListener(window, "blur", dismissOpenMenus)

async function ensureForwardAlive(): Promise<boolean> {
  const current = forward.value
  const portsApi = props.ports ?? injectedPorts
  if (!current || !portsApi) return true
  try {
    const active = await portsApi.list()
    if (forward.value?.id !== current.id) return false
    if (!active.some(entry => entry.id === current.id)) {
      retryNonce.value++
      return false
    }
  } catch {
    // Ignore transient list errors and keep the current forward.
  }
  return true
}

function isSameOrigin(previous: WebPreviewTarget | null, next: WebPreviewTarget): boolean {
  return previous?.protocol === next.protocol && previous?.host === next.host && previous?.port === next.port
}

async function applyTarget(raw: string): Promise<void> {
  const parsed = parseWebPreviewInput(raw)
  if (!parsed) {
    addressError.value = t("webPreview.invalidAddress")
    return
  }
  const previous = committedTarget.value
  const sameOrigin = isSameOrigin(previous, parsed)
  const samePath = previous?.path === parsed.path
  const logicalUrl = formatWebPreviewUrl(parsed)
  committedTarget.value = parsed
  addressInput.value = logicalUrl
  addressError.value = null
  emit("change", logicalUrl)

  if (sameOrigin && await ensureForwardAlive() && samePath) iframeKey.value++
}

watch(
  () => [props.initialUrl, props.navigationId] as const,
  async ([nextUrl, nextNavId], [, prevNavId]) => {
    const parsed = nextUrl ? parseWebPreviewInput(nextUrl) : null
    if (!parsed) return
    const previous = committedTarget.value
    const sameOrigin = isSameOrigin(previous, parsed)
    const samePath = previous?.path === parsed.path
    const explicitNavigation = nextNavId !== undefined && nextNavId !== prevNavId
    if (sameOrigin && samePath && !explicitNavigation) return

    const logicalUrl = formatWebPreviewUrl(parsed)
    committedTarget.value = parsed
    addressInput.value = logicalUrl
    addressError.value = null

    if (sameOrigin) {
      if (connectError.value) { retryNonce.value++; return }
      if (await ensureForwardAlive() && samePath) iframeKey.value++
    }
  },
)

async function reload(): Promise<void> {
  if (addressDirty.value && addressInput.value.trim()) return applyTarget(addressInput.value)
  if (connectError.value) { retryNonce.value++; return }
  if (await ensureForwardAlive()) iframeKey.value++
}

async function openExternal(): Promise<void> {
  const target = committedTarget.value
  if (!target || openingExternal.value || !externalUrl.value) return
  openingExternal.value = true
  addressError.value = null
  const currentForward = forward.value
  try {
    await externalForwards.openExternal({
      client,
      ports: props.ports ?? injectedPorts,
      target,
      local: isLocalDesktop.value,
      sessionId: props.sessionId,
      portTarget: teamId.value && machine.value?.id ? { teamId: teamId.value, machineId: machine.value.id } : undefined,
      handoff: currentForward
        ? {
            forward: currentForward,
            releasePanelOwnership: () => Boolean(releaseCurrentForwardOwnership?.(currentForward.id)),
            restorePanelOwnership: () => Boolean(restoreCurrentForwardOwnership?.(currentForward.id)),
          }
        : undefined,
      unavailableMessage: t("webPreview.unavailable"),
    })
  } catch (reason) {
    addressError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    openingExternal.value = false
  }
}

function startCornerResize(event: PointerEvent): void {
  if (event.button !== 0 || viewport.value.mode !== "fixed") return
  event.preventDefault()
  drag.value = { x: event.clientX, y: event.clientY, w: viewport.value.width, h: viewport.value.height, scale: fixedScale.value || 1 }
}

function onCornerKeydown(event: KeyboardEvent): void {
  if (viewport.value.mode !== "fixed") return
  const step = event.shiftKey ? 1 : 16
  const dx = event.key === "ArrowRight" ? step : event.key === "ArrowLeft" ? -step : 0
  const dy = event.key === "ArrowDown" ? step : event.key === "ArrowUp" ? -step : 0
  if (!dx && !dy) return
  event.preventDefault()
  viewport.value = { mode: "fixed", width: clampWebPreviewDimension(viewport.value.width + dx), height: clampWebPreviewDimension(viewport.value.height + dy) }
}
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-ui-surface text-ui-text" :aria-label="t('webPreview.title')" data-web-preview>
    <header class="flex shrink-0 items-center gap-1 border-b border-ui-border px-2 py-1.5">
      <UiButton variant="ghost" size="icon" :label="t('webPreview.reload')" :disabled="!actualUrl && !connectError" data-web-preview-reload @click="reload">
        <LoaderCircle v-if="connecting || loadingPage" :size="15" :stroke-width="1.75" class="animate-spin" aria-hidden="true" />
        <RotateCw v-else :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
      <form class="flex min-w-0 flex-1 items-center gap-1" @submit.prevent="applyTarget(addressInput)">
        <input v-model="addressInput" type="text" enterkeyhint="go" spellcheck="false" autocomplete="off" autocapitalize="off" :aria-label="t('webPreview.addressLabel')" :placeholder="t('webPreview.addressPlaceholder')" data-web-preview-address class="ui-input h-8 min-w-0 flex-1 px-2.5 text-xs" @input="addressError = null" />
        <UiButton v-if="addressDirty && addressInput.trim()" type="submit" size="sm" variant="primary" data-web-preview-go class="h-8 shrink-0 px-2.5 text-xs">{{ t('webPreview.open') }}</UiButton>
      </form>
      <WebPreviewViewportMenu :viewport="viewport" :fit-to-stage="fitToStage" :scale="fixedScale" :disabled="!actualUrl" @update:viewport="viewport = $event" @update:fit-to-stage="fitToStage = $event" />
      <UiButton variant="ghost" size="icon" :label="t('webPreview.openExternal')" :disabled="!externalUrl || openingExternal" data-web-preview-external @click="openExternal">
        <ExternalLink :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>
    </header>

    <div class="relative h-0 shrink-0">
      <ProgressRoot v-if="connecting || loadProgress !== null" :model-value="connecting && !actualUrl ? null : loadProgress" :max="100" :aria-label="t('webPreview.loadingProgress')" data-web-preview-progress class="absolute inset-x-0 top-0 z-20 h-[2.5px] w-full overflow-hidden bg-transparent">
        <ProgressIndicator class="h-full w-full bg-ui-accent transition-transform duration-200 ease-out data-[state=indeterminate]:animate-pulse" :style="connecting && !actualUrl ? undefined : { transform: `translateX(-${100 - (loadProgress ?? 0)}%)` }" />
      </ProgressRoot>
    </div>

    <p v-if="addressError" role="alert" data-web-preview-address-error class="m-0 border-b border-ui-danger/25 bg-ui-danger/5 px-3 py-1.5 text-xs text-ui-danger">{{ addressError }}</p>
    <div v-if="actualUrl" data-web-preview-embed-hint class="flex shrink-0 items-center justify-between gap-2 border-b border-ui-border bg-ui-canvas/60 px-3 py-0.5 text-[11px] text-ui-text-muted">
      <span class="min-w-0 truncate">{{ t('webPreview.embedBlockedHint') }}</span>
      <button type="button" data-web-preview-hint-external :disabled="openingExternal" class="inline-flex min-h-6 min-w-6 shrink-0 cursor-pointer items-center border-0 bg-transparent px-1.5 text-[11px] font-medium text-ui-accent hover:underline disabled:opacity-50" @click="openExternal">{{ t('webPreview.openExternal') }}</button>
    </div>

    <div v-if="!committedTarget" class="ui-empty flex-1 px-4" data-web-preview-empty>
      <Globe :size="28" class="mb-2 text-ui-text-muted" aria-hidden="true" />
      <p class="m-0 text-sm font-medium">{{ t('webPreview.emptyTitle') }}</p>
      <p class="m-0 mt-1 max-w-sm text-center text-[13px] leading-5 text-ui-text-muted">{{ t('webPreview.emptyDescription') }}</p>
      <div class="mt-3 flex flex-wrap items-center justify-center gap-1.5">
        <button v-for="port in QUICK_PORTS" :key="port" type="button" :data-web-preview-quick-port="port" class="cursor-pointer rounded-md border border-ui-border px-2 py-1 text-xs text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text" @click="applyTarget(String(port))">:{{ port }}</button>
      </div>
    </div>

    <div v-else-if="sessionArchived" class="ui-empty flex-1 px-4" data-web-preview-archived>
      <Globe :size="28" class="mb-2 text-ui-text-muted" aria-hidden="true" />
      <p class="m-0 text-sm font-medium">{{ t('webPreview.archivedTitle') }}</p>
      <p class="m-0 mt-1 max-w-sm text-center text-[13px] leading-5 text-ui-text-muted">{{ t('webPreview.archivedDescription') }}</p>
    </div>

    <div v-else-if="machineOffline" class="ui-empty flex-1 px-4" data-web-preview-offline>
      <Globe :size="28" class="mb-2 text-ui-text-muted" aria-hidden="true" />
      <p class="m-0 text-sm font-medium">{{ t('webPreview.offlineTitle') }}</p>
      <p class="m-0 mt-1 max-w-sm text-center text-[13px] leading-5 text-ui-text-muted">{{ t('webPreview.offlineDescription') }}</p>
    </div>

    <div v-else-if="connectError" class="flex flex-1 items-center justify-center p-4" data-web-preview-error>
      <div class="w-full max-w-md">
        <ErrorNotice :error="connectError" :title="t('webPreview.connectErrorTitle')" :description="connectError">
          <UiButton size="sm" data-web-preview-retry @click="retryNonce++">{{ t('webPreview.retry') }}</UiButton>
        </ErrorNotice>
      </div>
    </div>

    <div v-else-if="connecting && !actualUrl" class="ui-empty flex-1 px-4" data-web-preview-connecting>
      <LoaderCircle :size="24" class="mb-2 animate-spin text-ui-text-muted" aria-hidden="true" />
      <p class="m-0 text-sm text-ui-text-muted">{{ t('webPreview.connecting') }}</p>
    </div>

    <div v-else-if="actualUrl" ref="stageRef" data-web-preview-stage class="relative flex min-h-0 flex-1" :class="viewport.mode === 'fixed' ? 'items-center justify-center overflow-auto bg-ui-canvas p-4' : 'overflow-hidden'">
      <div
        :data-web-preview-frame="viewport.mode === 'fixed' ? '' : undefined"
        :class="viewport.mode === 'fixed' ? 'relative shrink-0 rounded-md border border-ui-border bg-white shadow-sm' : 'relative min-h-0 h-full w-full flex-1'"
        :style="viewport.mode === 'fixed' ? { width: `${Math.round(viewport.width * fixedScale)}px`, height: `${Math.round(viewport.height * fixedScale)}px` } : undefined"
      >
        <div
          :class="viewport.mode === 'fixed' ? 'overflow-hidden rounded-[5px]' : 'h-full w-full'"
          :style="viewport.mode === 'fixed' ? { width: `${viewport.width}px`, height: `${viewport.height}px`, transform: fixedScale < 1 ? `scale(${fixedScale})` : undefined, transformOrigin: 'top left' } : undefined"
        >
          <iframe :key="iframeKey" :src="actualUrl" :title="title" sandbox="allow-scripts allow-same-origin allow-forms allow-modals allow-downloads" data-web-preview-iframe class="block h-full w-full border-0 bg-white" :class="iframeMasked && 'pointer-events-none'" @load="finishPageLoad" @error="finishPageLoad" @focus="dismissOpenMenus" />
        </div>
        <div v-if="drag || iframeMasked" class="absolute inset-0 z-10" aria-hidden="true" />
        <button v-if="viewport.mode === 'fixed'" type="button" data-web-preview-resize="corner" :aria-label="t('webPreview.resizeViewport')" class="absolute -bottom-2 -right-2 z-20 h-3.5 w-3.5 cursor-nwse-resize touch-none select-none rounded-full border border-ui-surface bg-ui-border ui-motion hover:bg-ui-accent focus-visible:bg-ui-accent focus-visible:outline-none" @pointerdown="startCornerResize" @keydown="onCornerKeydown" />
      </div>
    </div>
  </section>
</template>
