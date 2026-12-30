<script setup lang="ts">
import type { AndroidEmulatorAction, AndroidEmulatorSummary, DesktopMediaApi } from "@deskfleet/client/desktop-media"
import { ArrowLeft, Circle, LoaderCircle, Play, Power, RotateCcw, RotateCw, Smartphone, Square } from "@lucide/vue"
import { watchImmediate } from "@vueuse/core"
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import ErrorNotice from "../../components/common/ErrorNotice.vue"
import UiButton from "../../components/common/UiButton.vue"
import { commonDesktopCodecs, useDesktopConnection } from "../../composables/useDesktopConnection.ts"
import { useDesktopInput } from "../../composables/useDesktopInput.ts"
import type { DesktopPointerMode } from "../../composables/useDesktopTouch.ts"
import { useMachineClient } from "../../composables/usePlatformClient.ts"
import type { WindowMachineTarget } from "../../sdk/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"

const ACTIONS = [
  { id: "back", icon: ArrowLeft, label: "androidPreview.back" },
  { id: "home", icon: Circle, label: "androidPreview.home" },
  { id: "recents", icon: Square, label: "androidPreview.recents" },
  { id: "rotate", icon: RotateCcw, label: "androidPreview.rotate" },
] as const satisfies readonly { id: AndroidEmulatorAction; icon: unknown; label: string }[]

const props = withDefaults(defineProps<{
  sessionId?: string
  machineId?: string
  hostMachine?: WindowMachineTarget
  desktop?: DesktopMediaApi
  initialEmulatorId?: string | null
  active?: boolean
}>(), { initialEmulatorId: null, active: true })

const emit = defineEmits<{ change: [emulatorId: string | null, displayName?: string] }>()
const { t } = useI18n()
const fleet = useFleetStore()
const desktopApi = props.desktop ?? useMachineClient().desktop

const emulators = shallowRef<AndroidEmulatorSummary[]>([])
const loadingList = ref(false)
const errorText = ref<string | null>(null)
const startingId = ref<string | null>(null)
const stopping = ref(false)
const selectedId = ref<string | null>(props.initialEmulatorId ?? null)
const video = shallowRef<HTMLVideoElement | null>(null)
const playbackBlocked = ref(false)

const connection = useDesktopConnection(desktopApi)
const { state, failure, stream } = connection
const pointerMode = ref<DesktopPointerMode>("absolute")
useDesktopInput(video, computed(() => props.active && connection.inputReady.value), connection.sendInput, ref(false), computed(() => props.active), connection.remoteClipboard, pointerMode)

const machine = computed(() =>
  props.hostMachine ?? (props.sessionId ? fleet.findSession(props.sessionId)?.machine : props.machineId ? fleet.findMachine(props.machineId) : undefined),
)
const offline = computed(() => Boolean(machine.value && !machine.value.local && !machine.value.online))
const supported = computed(() => typeof desktopApi.androidEmulators === "function")
const runningEmulators = computed(() => emulators.value.filter(e => e.running))
const stoppedEmulators = computed(() => emulators.value.filter(e => !e.running))
const selected = computed(() => selectedId.value ? emulators.value.find(e => e.id === selectedId.value) ?? null : null)
const busy = computed(() => loadingList.value || startingId.value !== null || stopping.value || state.value === "connecting" || state.value === "starting")

let gen = 0

async function refresh(autoConnect = false): Promise<void> {
  if (!supported.value || offline.value) return
  const current = ++gen
  loadingList.value = true
  errorText.value = null
  try {
    const items = await desktopApi.androidEmulators!()
    if (current !== gen) return
    emulators.value = items
    const target = selectedId.value ? items.find(e => e.id === selectedId.value) : undefined
    if (autoConnect && target?.running && !["connecting", "starting", "connected"].includes(state.value)) connectTo(target)
  } catch (e) {
    if (current === gen) {
      if (!stream.value) emulators.value = []
      errorText.value = e instanceof Error ? e.message : String(e)
    }
  } finally {
    if (current === gen) loadingList.value = false
  }
}

function connectTo(emu: AndroidEmulatorSummary): void {
  errorText.value = null
  selectedId.value = emu.id
  emit("change", emu.id, emu.name)
  const browser = typeof RTCRtpReceiver === "undefined" ? [] : RTCRtpReceiver.getCapabilities("video")?.codecs ?? []
  const codecs = commonDesktopCodecs(emu.codecs, browser)
  const resolved = codecs.length > 0 ? codecs : emu.codecs
  if (resolved.length === 0) { errorText.value = t("androidPreview.noCommonCodec"); return }
  void connection.connect({ displayId: 0, emulatorId: emu.id, codecs: resolved, audio: false, audioAvailable: false, liveSettings: true, control: true, fps: 30, maxWidth: 1080, maxHeight: 1920 })
}

async function selectOrStart(emu: AndroidEmulatorSummary): Promise<void> {
  if (emu.running) { connectTo(emu); return }
  if (!desktopApi.startAndroidEmulator) return
  errorText.value = null
  startingId.value = emu.id
  selectedId.value = emu.id
  emit("change", emu.id, emu.name)
  try {
    const started = await desktopApi.startAndroidEmulator(emu.id)
    await refresh(false)
    connectTo(started)
  } catch (e) {
    errorText.value = e instanceof Error ? e.message : String(e)
  } finally {
    if (startingId.value === emu.id) startingId.value = null
  }
}

async function onSelect(event: Event): Promise<void> {
  const id = (event.target as HTMLSelectElement).value
  if (!id) { await connection.disconnect(); selectedId.value = null; emit("change", null); return }
  const item = emulators.value.find(e => e.id === id)
  if (item) await selectOrStart(item)
}

async function reload(): Promise<void> {
  await refresh(false)
  if (selected.value?.running) { await connection.disconnect(); connectTo(selected.value) }
}

async function runAction(action: AndroidEmulatorAction): Promise<void> {
  if (!selectedId.value || !desktopApi.androidEmulatorAction) return
  errorText.value = null
  try { await desktopApi.androidEmulatorAction(selectedId.value, action) }
  catch (e) { errorText.value = e instanceof Error ? e.message : String(e) }
}

async function stopCurrent(): Promise<void> {
  if (!selectedId.value || !desktopApi.stopAndroidEmulator) return
  errorText.value = null
  stopping.value = true
  try {
    await connection.disconnect()
    await desktopApi.stopAndroidEmulator(selectedId.value)
    await refresh(false)
  } catch (e) {
    errorText.value = e instanceof Error ? e.message : String(e)
  } finally {
    stopping.value = false
  }
}

async function play(): Promise<void> {
  const el = video.value
  if (!el?.srcObject) return
  try { await el.play(); playbackBlocked.value = false } catch { playbackBlocked.value = true }
}

watch([video, stream], ([el, media]) => {
  playbackBlocked.value = false
  if (el) { el.srcObject = media; if (media) void play() }
}, { flush: "post" })

watchImmediate([() => machine.value?.id, () => Boolean(machine.value?.local || machine.value?.online), () => props.active], ([, ok, active]) => {
  if (!ok || !active) { void connection.disconnect(); return }
  void refresh(Boolean(selectedId.value))
})

watch(() => props.initialEmulatorId, next => {
  if (!next || next === selectedId.value) return
  selectedId.value = next
  const item = emulators.value.find(e => e.id === next)
  if (item) void selectOrStart(item)
})

onBeforeUnmount(() => { ++gen; void connection.disconnect() })
</script>

<template>
  <section class="flex h-full min-h-0 flex-col bg-ui-surface text-ui-text" :aria-label="t('androidPreview.title')" data-android-preview>
    <header class="flex shrink-0 items-center gap-1 border-b border-ui-border px-2 py-1.5">
      <UiButton variant="ghost" size="icon" :label="t('androidPreview.refresh')" :disabled="offline || !supported" data-android-preview-refresh @click="reload">
        <LoaderCircle v-if="busy" :size="15" :stroke-width="1.75" class="animate-spin" aria-hidden="true" />
        <RotateCw v-else :size="15" :stroke-width="1.75" aria-hidden="true" />
      </UiButton>

      <select :value="selectedId ?? ''" :disabled="offline || !supported || startingId !== null" :aria-label="t('androidPreview.selectEmulator')" data-android-preview-select class="ui-input h-8 min-w-0 flex-1 px-2 text-xs" @change="onSelect">
        <option value="">{{ t('androidPreview.selectPlaceholder') }}</option>
        <optgroup v-if="runningEmulators.length" :label="t('androidPreview.runningGroup')">
          <option v-for="e in runningEmulators" :key="e.id" :value="e.id">{{ e.name }}</option>
        </optgroup>
        <optgroup v-if="stoppedEmulators.length" :label="t('androidPreview.stoppedGroup')">
          <option v-for="e in stoppedEmulators" :key="e.id" :value="e.id">{{ e.name }} ({{ t('androidPreview.stopped') }})</option>
        </optgroup>
      </select>

      <template v-if="selected?.running">
        <UiButton v-for="a in ACTIONS" :key="a.id" variant="ghost" size="icon" :label="t(a.label)" :data-android-action="a.id" @click="runAction(a.id)">
          <component :is="a.icon" :size="14" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
        <UiButton variant="ghost" size="icon" :label="t('androidPreview.stop')" :disabled="stopping" data-android-preview-stop @click="stopCurrent">
          <Power :size="14" :stroke-width="1.75" aria-hidden="true" />
        </UiButton>
      </template>
    </header>

    <div class="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-hidden bg-ui-bg p-3">
      <p v-if="!supported" class="max-w-xs text-center text-xs text-ui-muted">{{ t('androidPreview.unavailable') }}</p>
      <div v-else-if="offline" class="max-w-xs text-center">
        <p class="text-sm font-medium">{{ t('androidPreview.offlineTitle') }}</p>
        <p class="mt-1 text-xs text-ui-muted">{{ t('androidPreview.offlineDescription') }}</p>
      </div>
      <div v-else-if="startingId" class="flex flex-col items-center gap-2 text-center">
        <LoaderCircle :size="24" :stroke-width="1.75" class="animate-spin text-ui-muted" aria-hidden="true" />
        <p class="text-xs text-ui-muted">{{ t('androidPreview.starting', { name: selected?.name ?? startingId }) }}</p>
      </div>
      <template v-else-if="stream && state !== 'error'">
        <video ref="video" autoplay playsinline muted tabindex="0" data-android-preview-video class="max-h-full max-w-full cursor-pointer rounded-lg bg-black object-contain shadow-md outline-none" />
        <UiButton v-if="playbackBlocked" size="sm" variant="primary" class="absolute bottom-4" @click="play">
          <Play :size="14" aria-hidden="true" />{{ t('androidPreview.resumeVideo') }}
        </UiButton>
      </template>
      <div v-else-if="failure || errorText" class="flex max-w-sm flex-col items-center gap-3">
        <ErrorNotice
          :title="t('androidPreview.errorTitle')"
          :description="errorText ?? failure?.detail ?? t('androidPreview.connectionFailed')"
          :error="errorText ?? failure?.detail"
          :relay-denied-reason="errorText ? undefined : failure?.relayDeniedReason"
        />
        <UiButton size="sm" variant="primary" data-android-preview-retry @click="reload">{{ t('androidPreview.retry') }}</UiButton>
      </div>
      <div v-else-if="state === 'connecting' || state === 'starting'" class="flex flex-col items-center gap-2 text-center">
        <LoaderCircle :size="24" :stroke-width="1.75" class="animate-spin text-ui-muted" aria-hidden="true" />
        <p class="text-xs text-ui-muted">{{ t('androidPreview.connecting') }}</p>
      </div>
      <div v-else class="flex w-full max-w-xs flex-col items-center gap-4 text-center">
        <Smartphone :size="28" :stroke-width="1.5" class="text-ui-muted" aria-hidden="true" />
        <div>
          <p class="text-sm font-medium">{{ t('androidPreview.emptyTitle') }}</p>
          <p class="mt-1 text-xs text-ui-muted">{{ t('androidPreview.emptyDescription') }}</p>
        </div>
        <div v-if="emulators.length" class="flex w-full flex-col gap-1.5 text-left">
          <button v-for="e in emulators" :key="e.id" type="button" :data-android-emulator-item="e.id" class="flex items-center justify-between gap-2 rounded-lg border border-ui-border bg-ui-surface px-3 py-2 text-xs transition hover:border-ui-accent" @click="selectOrStart(e)">
            <span class="flex min-w-0 items-center gap-2">
              <span class="h-2 w-2 shrink-0 rounded-full" :class="e.running ? 'bg-emerald-500' : 'bg-ui-muted/40'" aria-hidden="true" />
              <span class="truncate font-medium">{{ e.name }}</span>
            </span>
            <span class="shrink-0 text-[11px] text-ui-muted">{{ e.running ? t('androidPreview.connect') : t('androidPreview.startAndPreview') }}</span>
          </button>
        </div>
        <p v-else-if="!loadingList" class="text-xs text-ui-muted">{{ t('androidPreview.noEmulators') }}</p>
      </div>
    </div>
  </section>
</template>
