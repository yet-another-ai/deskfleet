import { OUTLINE_SPECTRUM_BINS, type OutlineAudioApi } from "@deskfleet/client/outline-audio"
import { getClient } from "@deskfleet/client/platform"
import { fittedOklch } from "@proj-airi/chromatic"
import { useEventListener, useRafFn } from "@vueuse/core"
import { defineStore, type Pinia } from "pinia"
import {
  computed,
  hasInjectionContext,
  inject,
  onScopeDispose,
  ref,
  watch,
  type InjectionKey,
} from "vue"
import { i18n } from "../i18n/index.ts"
import { useAppearanceStore } from "./appearance.ts"

const BAND_COUNT = 24
const STEREO_BANDS = BAND_COUNT * 2
const FFT_SIZE = 4096
const SMOOTHING = 0.2
export const OUTLINE_MIN_WIDTH = 6
const MIN_HZ = 80
const MAX_HZ = 2_400
const MIN_DB = -80
const MAX_DB = -10
const TILT_DB_PER_OCT = 1.8
const SIGNAL_THRESHOLD = 0.02
const STEVENS_EXPONENT = 0.65
// When silent, poll Web Audio analysers and advance idle RGB at a gentle cadence instead of 60 FPS.
const SILENT_POLL_MS = 50
const IDLE_RGB_FRAME_MS = 1000 / 24
const DEVICE_CHANGE_DEBOUNCE_MS = 250
const OUTPUT_DEVICE_POLL_MS = 1_500

const AMP_LUT = Float32Array.from({ length: 256 }, (_, byte) =>
  byte === 0 ? 0 : 10 ** (((byte / 255) * (MAX_DB - MIN_DB) + MIN_DB - MAX_DB) / 20),
)

export function computeChannelBands(bins: Uint8Array, sampleRate: number, channel: 0 | 1, output: Float32Array): void {
  if (bins.length < 2 || sampleRate <= 0) return
  const maxBin = bins.length - 1
  const binScale = FFT_SIZE / sampleRate
  const ratio = Math.min(MAX_HZ, sampleRate * 0.45) / MIN_HZ
  if (ratio <= 1) return

  for (let band = 0; band < BAND_COUNT; band++) {
    const f0 = MIN_HZ * ratio ** (band / BAND_COUNT)
    const fc = MIN_HZ * ratio ** ((band + 0.5) / BAND_COUNT)
    const f1 = MIN_HZ * ratio ** ((band + 1) / BAND_COUNT)
    const startBin = Math.max(1, Math.ceil(f0 * binScale))
    const endBin = Math.min(maxBin, Math.floor(f1 * binScale))
    const pos = Math.min(maxBin, Math.max(1, fc * binScale))
    const lo = Math.floor(pos)
    const frac = pos - lo
    let peak = AMP_LUT[bins[lo] ?? 0]! * (1 - frac) + AMP_LUT[bins[Math.min(maxBin, lo + 1)] ?? 0]! * frac
    let sumSq = peak * peak
    let count = 1

    for (let bin = startBin; bin <= endBin; bin++) {
      const amp = AMP_LUT[bins[bin] ?? 0]!
      if (amp > peak) peak = amp
      sumSq += amp * amp
      count++
    }

    const amplitude = peak * 0.4 + Math.sqrt(sumSq / count) * 0.6
    const tilt = (fc / MIN_HZ) ** (TILT_DB_PER_OCT / 6.0206)
    const perceived = Math.min(1, (amplitude * tilt) ** STEVENS_EXPONENT)
    const slot = channel === 0 ? BAND_COUNT - 1 - band : BAND_COUNT + band
    output[slot] = perceived < SIGNAL_THRESHOLD ? 0 : perceived
  }
}

function demoBandTarget(slot: number, now: number): number {
  const ch = slot < BAND_COUNT ? 0 : 1
  const band = ch === 0 ? BAND_COUNT - 1 - slot : slot - BAND_COUNT
  const u = band / (BAND_COUNT - 1)
  const t = now * 0.001
  const phase = ch * 1.15
  const beat = t * 1.9
  const kickPhase = beat % 1
  const kick = (kickPhase < 0.18 ? Math.sin((kickPhase / 0.18) * Math.PI) : 0) * Math.exp(-u * u * 5.2)

  const eighthPhase = (beat * 2 + ch * 0.16) % 1
  const eighthEnv = eighthPhase < 0.3 ? Math.sin((eighthPhase / 0.3) * Math.PI) : 0
  const ripple = Math.max(0, Math.sin(u * 5.4 - t * 6.2 + phase) * 0.62 + Math.sin(u * 9.2 - t * 3.6 - phase) * 0.38)
  const mids = ripple * (0.22 + 0.78 * eighthEnv) * Math.sin(u * Math.PI) * 0.92

  const hatPhase = ((beat + 0.5 + ch * 0.25) * 2) % 1
  const hatEnv = hatPhase < 0.22 ? Math.sin((hatPhase / 0.22) * Math.PI) : 0
  const shimmer = (0.5 + 0.5 * Math.sin(u * 11 + t * 8.5 + phase)) * hatEnv * (u ** 1.25) * 0.68

  return Math.min(1, (kick + mids + shimmer) * (0.84 + 0.16 * Math.sin(t * 1.3 + phase * 0.5)))
}

function canUseDisplayAudioCapture(): boolean {
  return typeof AudioContext !== "undefined"
    && typeof navigator.mediaDevices?.getDisplayMedia === "function"
}

function formatOutlineAudioError(reason: unknown): string {
  if (reason instanceof DOMException && (reason.name === "NotSupportedError" || reason.name === "NotFoundError")) {
    return i18n.global.t("appearance.outlineAudioUnsupported")
  }
  if (reason instanceof DOMException && reason.name === "NotAllowedError") {
    return i18n.global.t("appearance.outlineAudioPermissionDenied")
  }
  const code = (reason as { code?: unknown } | null | undefined)?.code
  if (code === "permission-denied") return i18n.global.t("appearance.outlineAudioPermissionDenied")
  if (code === "unavailable") return i18n.global.t("appearance.outlineAudioUnavailable")
  return reason instanceof Error ? reason.message : String(reason)
}

function isUserCancellation(reason: unknown): boolean {
  return reason instanceof DOMException && (reason.name === "NotAllowedError" || reason.name === "AbortError")
}

function isActivationRequiredError(reason: unknown): boolean {
  return reason instanceof DOMException && reason.name === "InvalidStateError"
}

interface DefaultAudioOutput {
  key: string | null
  label: string | null
}

function formatDefaultAudioOutputLabel(label: string): string | null {
  const trimmed = label.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^Default\s*-\s*/i, "").trim()
  return stripped || trimmed
}

async function readDefaultAudioOutput(): Promise<DefaultAudioOutput> {
  const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
  if (typeof mediaDevices?.enumerateDevices !== "function") return { key: null, label: null }
  try {
    const devices = await mediaDevices.enumerateDevices()
    const outputs = devices.filter(device => device.kind === "audiooutput")
    const primary = outputs.find(device => device.deviceId === "default") ?? outputs[0]
    if (!primary) return { key: null, label: null }
    const rawLabel = primary.label.trim()
    let label = formatDefaultAudioOutputLabel(rawLabel)
    let identity = primary.groupId || (label && label.toLowerCase() !== "default" ? label : "")
    if ((!label || label.toLowerCase() === "default") && primary.groupId) {
      const match = outputs.find(
        device => device.deviceId !== "default" && device.deviceId !== "communications" && device.groupId === primary.groupId && device.label.trim(),
      )
      if (match) {
        label = match.label.trim()
        identity = `${match.deviceId}\0${match.groupId}\0${label}`
      }
    }
    // Never treat the constant "default" alias alone as a physical device identity.
    return { key: identity ? `${identity}\0${rawLabel}` : null, label }
  } catch {
    return { key: null, label: null }
  }
}

const defineOutlineAudioStore = defineStore("outline-audio", () => {
  const host = getClient()
  const nativeApi = host.outlineAudio
  const isDesktopLoopback = host.platform !== "web"
  const appearance = useAppearanceStore()

  const supported = ref(nativeApi ? true : canUseDisplayAudioCapture())
  const starting = ref(false)
  const error = ref<string | null>(null)
  const outputDevice = ref<string | null>(null)
  const decayOverride = ref<number>()
  const decayMs = computed(() => decayOverride.value ?? appearance.settings.outlineAudioDecayMs)
  const active = ref(false)
  // Scoped reactive signals read only by leaf Vapor AgentOutlineBar components.
  const bandTick = ref(0)
  const hue = ref(220)

  let previewCount = 0
  let rgbConsumers = 0
  let activity = 0
  const bands = new Float32Array(STEREO_BANDS)
  const raw = new Float32Array(STEREO_BANDS)
  const targets = new Float32Array(STEREO_BANDS)
  const bins = new Uint8Array(OUTLINE_SPECTRUM_BINS)
  let runningPeak = 0.3
  let prevTime = 0
  let silentPollElapsedMs = 0
  let idleRgbElapsedMs = 0
  let nativeSpectrumDirty = false
  let context: AudioContext | undefined
  let analysers: [AnalyserNode, AnalyserNode] | undefined
  let releaseCaptureResources: (() => void) | undefined
  let sessionToken = 0
  let desktopCaptureInFlight = false
  let deviceChangeTimer: ReturnType<typeof setTimeout> | undefined
  let outputDeviceRequest = 0
  let lastOutputKey: string | null = null

  function hasActiveSource(): boolean {
    return previewCount > 0 || Boolean(analysers) || Boolean(releaseCaptureResources) || rgbConsumers > 0
  }

  function syncActiveFlag(): void {
    const isActive = activity > 0
    if (active.value !== isActive) active.value = isActive
  }

  function step(): void {
    if (document.hidden) {
      pause()
      return
    }
    const now = performance.now()
    const dt = prevTime > 0 ? Math.min(64, now - prevTime) : 16.67
    prevTime = now

    const silentWithAnalyser = Boolean(analysers && context) && activity === 0 && previewCount === 0
    let sampledAnalyser = false
    if (analysers && context) {
      if (!silentWithAnalyser || silentPollElapsedMs >= SILENT_POLL_MS) {
        silentPollElapsedMs = 0
        sampledAnalyser = true
        analysers[0].getByteFrequencyData(bins)
        computeChannelBands(bins, context.sampleRate, 0, raw)
        analysers[1].getByteFrequencyData(bins)
        computeChannelBands(bins, context.sampleRate, 1, raw)
      } else {
        silentPollElapsedMs += dt
      }
    }

    const needsSignalUpdate = previewCount > 0 || activity > 0 || sampledAnalyser || nativeSpectrumDirty
    nativeSpectrumDirty = false

    let frameMax = 0
    let frameSum = 0
    if (needsSignalUpdate) {
      for (let i = 0; i < STEREO_BANDS; i++) {
        const value = raw[i] ?? 0
        if (value > frameMax) frameMax = value
        frameSum += value
      }
    }

    const hasSignal = frameMax > 0 || previewCount > 0
    const wasActive = activity > 0

    if (hasSignal || wasActive) {
      if (frameMax === 0 && previewCount > 0) {
        for (let i = 0; i < STEREO_BANDS; i++) {
          targets[i] = demoBandTarget(i, now)
        }
      } else {
        runningPeak = frameMax > runningPeak
          ? runningPeak + (frameMax - runningPeak) * 0.14
          : Math.max(0.25, runningPeak * 0.997)
        const frameMean = frameSum / STEREO_BANDS / runningPeak
        for (let i = 0; i < STEREO_BANDS; i++) {
          const norm = Math.min(1, (raw[i] ?? 0) / runningPeak)
          const prominence = Math.max(0, norm - frameMean * 0.28) / Math.max(0.6, 1 - frameMean * 0.22)
          targets[i] = Math.min(1, norm * 0.55 + prominence * 0.45)
        }
      }

      const release = decayMs.value > 0 ? 1 - Math.exp(-dt / decayMs.value) : 1
      for (let i = 0; i < STEREO_BANDS; i++) {
        const prev = targets[Math.max(0, i - 1)] ?? 0
        const curr = targets[i] ?? 0
        const next = targets[Math.min(STEREO_BANDS - 1, i + 1)] ?? 0
        const target = prev * 0.22 + curr * 0.56 + next * 0.22
        const current = bands[i] ?? 0
        const updated = current + (target - current) * (target > current ? 0.4 : release)
        bands[i] = updated < 0.002 ? 0 : updated
      }

      activity = hasSignal
        ? Math.min(1, activity + (1 - activity) * 0.18)
        : Math.max(0, activity * (1 - release) - 0.002)
      syncActiveFlag()
      bandTick.value++
      if (rgbConsumers > 0) hue.value = (now * 0.07) % 360
      return
    }

    // Completely silent: only advance RGB wave when an outline renders RGB, throttled to ~24 FPS.
    if (rgbConsumers > 0) {
      idleRgbElapsedMs += dt
      if (idleRgbElapsedMs >= IDLE_RGB_FRAME_MS) {
        idleRgbElapsedMs %= IDLE_RGB_FRAME_MS
        hue.value = (now * 0.07) % 360
      }
    } else if (!analysers && previewCount === 0) {
      // Native capture pushes spectrum events asynchronously; pause the rAF loop while silent with RGB off.
      pause()
    }
  }

  const { pause, resume } = useRafFn(step, { immediate: false })

  function ensureRunning(): void {
    if (document.hidden) return
    if (hasActiveSource()) {
      prevTime = 0
      silentPollElapsedMs = SILENT_POLL_MS
      idleRgbElapsedMs = IDLE_RGB_FRAME_MS
      resume()
    }
  }

  useEventListener(document, "visibilitychange", () => {
    if (document.hidden) pause()
    else ensureRunning()
  })

  function resetSignalState(): void {
    analysers = undefined
    context = undefined
    raw.fill(0)
    targets.fill(0)
    bands.fill(0)
    runningPeak = 0.3
    nativeSpectrumDirty = false
    if (previewCount === 0) {
      activity = 0
      syncActiveFlag()
      bandTick.value++
      if (rgbConsumers === 0) pause()
    }
  }

  function clearDeviceChangeTimer(): void {
    if (deviceChangeTimer !== undefined) {
      clearTimeout(deviceChangeTimer)
      deviceChangeTimer = undefined
    }
  }

  function stopCapture(): void {
    sessionToken++
    desktopCaptureInFlight = false
    clearDeviceChangeTimer()
    const cleanup = releaseCaptureResources
    releaseCaptureResources = undefined
    cleanup?.()
    resetSignalState()
  }

  async function stopAndDisable(): Promise<void> {
    stopCapture()
    if (appearance.settings.outlineAudio) {
      await appearance.set({ outlineAudio: false })
    }
  }

  function connectAudioStream(ctx: AudioContext, audioTrack: MediaStreamTrack): void {
    const source = ctx.createMediaStreamSource(new MediaStream([audioTrack]))
    const upmix = ctx.createGain()
    upmix.channelCount = 2
    upmix.channelCountMode = "explicit"
    upmix.channelInterpretation = "speakers"
    const splitter = ctx.createChannelSplitter(2)
    source.connect(upmix)
    upmix.connect(splitter)

    const nodes = [0, 1].map(ch => {
      const node = ctx.createAnalyser()
      node.fftSize = FFT_SIZE
      node.smoothingTimeConstant = SMOOTHING
      node.minDecibels = MIN_DB
      node.maxDecibels = MAX_DB
      splitter.connect(node, ch)
      return node
    }) as [AnalyserNode, AnalyserNode]

    // Desktop keeps the saved preference and recaptures on the next gesture; Web must ask the user to share again.
    const onEnded = isDesktopLoopback ? () => startDesktopLoopback() : () => { void stopAndDisable() }
    audioTrack.addEventListener("ended", onEnded, { once: true })
    context = ctx
    analysers = nodes
    releaseCaptureResources = () => {
      audioTrack.removeEventListener("ended", onEnded)
      audioTrack.stop()
      void ctx.close()
    }
    prevTime = 0
    silentPollElapsedMs = SILENT_POLL_MS
    idleRgbElapsedMs = IDLE_RGB_FRAME_MS
    ensureRunning()
    step()
  }

  function attachNativeSubscriptions(api: OutlineAudioApi): void {
    const offSpectrum = api.onSpectrum(({ sampleRate, bins: incoming }) => {
      computeChannelBands(incoming.subarray(0, OUTLINE_SPECTRUM_BINS), sampleRate, 0, raw)
      computeChannelBands(incoming.subarray(OUTLINE_SPECTRUM_BINS, OUTLINE_SPECTRUM_BINS * 2), sampleRate, 1, raw)
      nativeSpectrumDirty = true
      ensureRunning()
    })
    const offStopped = api.onStopped(() => { void stopAndDisable() })
    releaseCaptureResources = () => {
      offSpectrum()
      offStopped()
      void api.stop()
    }
    prevTime = 0
    idleRgbElapsedMs = IDLE_RGB_FRAME_MS
    ensureRunning()
    step()
  }

  /** Resolves false when a newer session superseded this capture. */
  async function captureDisplayStream(token: number): Promise<boolean> {
    // Create and resume the context before the first await so strict browsers unlock it within the user gesture.
    const ctx = new AudioContext()
    void ctx.resume()
    let audioTrack: MediaStreamTrack | undefined
    try {
      const media = await navigator.mediaDevices.getDisplayMedia({
        video: { width: 1, height: 1, frameRate: 1 },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: "include",
      } as DisplayMediaStreamOptions)
      audioTrack = media.getAudioTracks()[0]
      for (const track of media.getTracks()) {
        if (track !== audioTrack) track.stop()
      }
      if (!audioTrack) throw new Error(i18n.global.t("appearance.outlineAudioNoAudio"))
    } catch (reason) {
      void ctx.close()
      throw reason
    }
    if (token !== sessionToken) {
      audioTrack.stop()
      void ctx.close()
      return false
    }
    connectAudioStream(ctx, audioTrack)
    return true
  }

  function startDesktopLoopback(options?: { requireActivation?: boolean }): void {
    stopCapture()
    if (!supported.value) return
    const token = sessionToken
    const armGesture = () => {
      const stop = useEventListener(["pointerdown", "keydown"], () => {
        stop()
        if (token === sessionToken) begin()
      }, { capture: true, once: true })
      releaseCaptureResources = stop
    }
    const begin = () => {
      desktopCaptureInFlight = true
      captureDisplayStream(token)
        .catch(reason => {
          if (token !== sessionToken) return
          if (isActivationRequiredError(reason) && navigator.userActivation && !navigator.userActivation.isActive) {
            armGesture()
            return
          }
          console.warn("Could not start outline audio loopback:", reason)
          error.value = formatOutlineAudioError(reason)
          void stopAndDisable()
        })
        .finally(() => {
          if (token === sessionToken) desktopCaptureInFlight = false
        })
    }
    if ((options?.requireActivation ?? true) && navigator.userActivation && !navigator.userActivation.isActive) {
      armGesture()
      return
    }
    begin()
  }

  async function checkOutputDevice(options?: { rebindOnUnknown?: boolean }): Promise<void> {
    if (!isDesktopLoopback || !appearance.settings.outlineAudio) {
      outputDeviceRequest++
      lastOutputKey = null
      outputDevice.value = null
      return
    }
    const request = ++outputDeviceRequest
    const token = sessionToken
    const { key, label } = await readDefaultAudioOutput()
    if (request !== outputDeviceRequest || !appearance.settings.outlineAudio) return
    const previousKey = lastOutputKey
    outputDevice.value = label
    if (key !== null) lastOutputKey = key
    const changed = previousKey !== null && key !== null && key !== previousKey
    const unknownFallback = Boolean(options?.rebindOnUnknown) && (previousKey === null || key === null)
    if ((changed || unknownFallback) && token === sessionToken && (analysers || desktopCaptureInFlight)) {
      // Chromium binds Windows WASAPI loopback to the default render endpoint at open time;
      // reopen the stream so playback routed to the new default output device is captured.
      startDesktopLoopback({ requireActivation: false })
    }
  }

  function onDesktopDeviceChange(): void {
    if (!appearance.settings.outlineAudio) return
    clearDeviceChangeTimer()
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = undefined
      void checkOutputDevice({ rebindOnUnknown: true })
    }, DEVICE_CHANGE_DEBOUNCE_MS)
  }

  function reconnect(): void {
    if (!isDesktopLoopback || !appearance.settings.outlineAudio) return
    error.value = null
    startDesktopLoopback()
    void checkOutputDevice()
  }

  if (isDesktopLoopback) {
    watch(() => appearance.settings.outlineAudio, (enabled, _, onCleanup) => {
      if (!enabled) {
        outputDeviceRequest++
        lastOutputKey = null
        outputDevice.value = null
        stopCapture()
        return
      }
      startDesktopLoopback()
      void checkOutputDevice()
      const mediaDevices = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined
      if (typeof mediaDevices?.addEventListener === "function" && typeof mediaDevices?.removeEventListener === "function") {
        onCleanup(useEventListener(mediaDevices, "devicechange", onDesktopDeviceChange))
      }
      // Chromium suppresses `devicechange` without mic/camera (`media`) permission, so also
      // check the default `audiooutput` entry exposed via `speaker-selection`.
      if (typeof mediaDevices?.enumerateDevices === "function") {
        const poll = setInterval(() => { void checkOutputDevice() }, OUTPUT_DEVICE_POLL_MS)
        const offFocus = useEventListener("focus", () => { void checkOutputDevice() })
        const offVisibility = typeof document !== "undefined"
          ? useEventListener(document, "visibilitychange", () => {
              if (!document.hidden) void checkOutputDevice()
            })
          : undefined
        onCleanup(() => {
          clearInterval(poll)
          offFocus()
          offVisibility?.()
        })
      }
    }, { immediate: true })
  }

  async function initialize(): Promise<void> {
    if (nativeApi) {
      const status = await nativeApi.status()
      supported.value = status.supported
      if (status.active) attachNativeSubscriptions(nativeApi)
      if (appearance.settings.outlineAudio !== status.active) {
        await appearance.set({ outlineAudio: status.active })
      }
      return
    }
    // A browser reload drops the shared stream; the user must share again.
    if (!isDesktopLoopback && appearance.settings.outlineAudio) {
      await appearance.set({ outlineAudio: false })
    }
  }

  async function setEnabled(enabled: boolean): Promise<void> {
    error.value = null
    if (!enabled) return stopAndDisable()
    if (isDesktopLoopback) {
      await appearance.set({ outlineAudio: true })
      return
    }

    stopCapture()
    const token = sessionToken
    starting.value = true
    try {
      let started: boolean
      if (nativeApi) {
        started = await nativeApi.start()
        if (token !== sessionToken) {
          if (started) await nativeApi.stop()
          return
        }
        if (started) attachNativeSubscriptions(nativeApi)
      } else {
        started = await captureDisplayStream(token)
      }
      if (token === sessionToken && started !== appearance.settings.outlineAudio) {
        await appearance.set({ outlineAudio: started })
      }
    } catch (reason) {
      if (token !== sessionToken) return
      if (!isUserCancellation(reason)) error.value = formatOutlineAudioError(reason)
      if (appearance.settings.outlineAudio) {
        await appearance.set({ outlineAudio: false })
      }
    } finally {
      starting.value = false
    }
  }

  function startPreview(): () => void {
    previewCount++
    prevTime = 0
    idleRgbElapsedMs = IDLE_RGB_FRAME_MS
    ensureRunning()
    return () => {
      previewCount = Math.max(0, previewCount - 1)
      if (previewCount === 0 && !releaseCaptureResources) {
        bands.fill(0)
        activity = 0
        syncActiveFlag()
        bandTick.value++
        if (rgbConsumers === 0) pause()
      }
    }
  }

  function retainRgb(): () => void {
    rgbConsumers++
    ensureRunning()
    return () => {
      rgbConsumers = Math.max(0, rgbConsumers - 1)
      if (!hasActiveSource()) pause()
    }
  }

  function width(index: number, count: number, baseline: number, targetMaxWidth: number): number {
    void bandTick.value
    const mix = activity
    if (mix <= 0) return baseline
    const pos = (count > 1 ? (index / (count - 1)) ** 1.27 : 0.5) * (STEREO_BANDS - 1)
    const lo = Math.floor(pos)
    const hi = Math.min(STEREO_BANDS - 1, lo + 1)
    const energy = (bands[lo] ?? 0) * (1 - (pos - lo)) + (bands[hi] ?? 0) * (pos - lo)
    const audioWidth = OUTLINE_MIN_WIDTH + energy * (Math.max(OUTLINE_MIN_WIDTH, targetMaxWidth) - OUTLINE_MIN_WIDTH)
    return baseline * (1 - mix) + audioWidth * mix
  }

  function color(index: number, highlighted: boolean): string {
    const deg = (((hue.value - index * 18) % 360) + 360) % 360
    const { l, c, h } = fittedOklch(500, deg)
    return `oklch(${l.toFixed(3)} ${c.toFixed(3)} ${h.toFixed(1)}deg / ${highlighted ? 1 : 0.72})`
  }

  onScopeDispose(() => {
    rgbConsumers = 0
    outputDeviceRequest++
    stopCapture()
    pause()
  })

  return {
    supported, starting, error, outputDevice, decayOverride, active,
    initialize, setEnabled, reconnect, startPreview, retainRgb, width, color,
  }
})

type OutlineAudioStore = ReturnType<typeof defineOutlineAudioStore>
export const outlineAudioStoreKey: InjectionKey<OutlineAudioStore> = Symbol("client-outline-audio")

/** Nested machine apps reuse the client-owned audio controller across routes and machines. */
export function useOutlineAudioStore(pinia?: Pinia): OutlineAudioStore {
  return (!pinia && hasInjectionContext() ? inject(outlineAudioStoreKey, undefined) : undefined)
    ?? defineOutlineAudioStore(pinia)
}
