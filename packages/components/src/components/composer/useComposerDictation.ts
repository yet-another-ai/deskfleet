import type { SpeechApi, SpeechEvent } from "@deskfleet/client/speech"
import { useEventListener } from "@vueuse/core"
import { computed, nextTick, onScopeDispose, ref, watch, type Ref } from "vue"
import { reconcileComposerMentions, type ComposerMention } from "../../services/composer-mentions.ts"

type SpeechError = Extract<SpeechEvent, { type: "error" }>["code"]
interface DictationOptions {
  api?: SpeechApi
  enabled: Ref<boolean>
  locale: () => string
  scope: () => string
  disabled: () => boolean
  draft: Ref<string>
  mentions: Ref<ComposerMention[]>
  textarea: Readonly<Ref<HTMLTextAreaElement | null>>
}

interface Recording {
  id: string
  start: number
  end: number
  draft: string
  mentions: ComposerMention[]
  hasResult: boolean
  replacementSelection?: { text: string; start: number; end: number }
}

function changedRange(before: string, after: string): [number, number, number] {
  let start = 0
  while (start < before.length && start < after.length && before[start] === after[start]) start++
  let oldEnd = before.length, newEnd = after.length
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) { oldEnd--; newEnd-- }
  return [start, oldEnd, newEnd]
}

/** Recognition updates replace the dictated range directly inside the editable draft. */
export function useComposerDictation(options: DictationOptions) {
  const supported = ref(false)
  const state = ref<"idle" | "starting" | "listening" | "stopping">("idle")
  const levels = ref<number[]>(Array.from({ length: 18 }, () => 0))
  const error = ref<SpeechError>()
  const active = computed(() => state.value !== "idle")
  const visible = computed(() => options.enabled.value && supported.value)
  let recording: Recording | undefined
  let disposed = false
  let statusGeneration = 0
  let selectionGeneration = 0
  let stopWaiters: Array<() => void> = []
  let stopOutcome: "completed" | "cancelled" | "failed" | undefined

  function notifyStopped(): void {
    const waiters = stopWaiters
    stopWaiters = []
    for (const waiter of waiters) waiter()
  }

  function cancel(reason: "user" | "system" = "user"): void {
    const previous = recording
    recording = undefined
    state.value = "idle"
    selectionGeneration++
    levels.value = levels.value.map(() => 0)
    if (previous) {
      // Only an explicit `"system"` reason is a failure. Template `@click="dictation.cancel"`
      // passes the MouseEvent, which must still count as a user cancel.
      stopOutcome = reason === "system" ? "failed" : "cancelled"
      void options.api?.cancel(previous.id).catch(() => {})
    }
    notifyStopped()
  }

  function fail(code: SpeechError): void {
    cancel("system")
    error.value = code
  }

  useEventListener(document, "visibilitychange", () => { if (document.hidden) cancel("system") })
  useEventListener(window, "pagehide", () => cancel("system"))

  function updateDraft(current: Recording, recognized: string): void {
    const text = recognized.trim()
    if (!text && !current.hasResult) return
    const before = current.draft
    const prefix = before.slice(0, current.start), suffix = before.slice(current.end)
    const word = /[\p{Script=Latin}\p{N}]/u
    const leading = word.test(prefix.at(-1) ?? "") && word.test(text[0] ?? "") ? " " : ""
    const trailing = word.test(text.at(-1) ?? "") && word.test(suffix[0] ?? "") ? " " : ""
    const inserted = leading + text + trailing
    const after = prefix + inserted + suffix
    const input = options.textarea.value
    const selection = input && input.ownerDocument.activeElement === input
      ? { text: input.value, start: input.selectionStart, end: input.selectionEnd, direction: input.selectionDirection }
      : undefined
    if (!current.hasResult && selection && selection.text === before && selection.start !== selection.end
      && selection.start === current.start && selection.end === current.end) current.replacementSelection = selection
    const replacedInitialSelection = selection && current.replacementSelection
      && selection.text === current.replacementSelection.text && selection.start === current.replacementSelection.start
      && selection.end === current.replacementSelection.end
    // defineModel can echo its parent update on the next tick. Keep successive
    // recognition events in the same tick attached to the latest emitted draft.
    const mentions = options.draft.value === before ? options.mentions.value : current.mentions
    current.mentions = reconcileComposerMentions(before, after, mentions)
    current.draft = after
    current.end = current.start + inserted.length
    current.hasResult = true
    options.mentions.value = current.mentions
    options.draft.value = after
    const scope = options.scope()
    const generation = ++selectionGeneration
    void nextTick(() => {
      if (generation === selectionGeneration) current.replacementSelection = undefined
      if (!selection || !input || disposed || generation !== selectionGeneration || options.scope() !== scope
        || options.draft.value !== after || input.value !== after || input.ownerDocument.activeElement !== input) return
      // Map from the actual DOM value, which can lag multiple same-tick results.
      // Only restore the already-focused input; another control keeps its focus.
      const [start, oldEnd, newEnd] = changedRange(selection.text, after)
      const map = (position: number) => position >= oldEnd ? position + newEnd - oldEnd : position <= start ? position : newEnd
      const replacedSelection = selection.start !== selection.end && selection.start >= start && selection.end <= oldEnd
      // A selected replacement can share a prefix with the result, outside the diff.
      const replacementEnd = replacedInitialSelection ? current.end : replacedSelection ? newEnd : undefined
      input.setSelectionRange(replacementEnd ?? map(selection.start), replacementEnd ?? map(selection.end), selection.direction)
    })
  }

  const unsubscribe = options.api?.onEvent(event => {
    const current = recording
    if (!current || event.sessionId !== current.id) return
    switch (event.type) {
      case "started": if (state.value === "starting") state.value = "listening"; break
      case "result": updateDraft(current, event.text); break
      case "level": levels.value = [...levels.value.slice(1), Math.max(0, Math.min(1, event.level))]; break
      case "error": fail(event.code); break
      case "ended":
        recording = undefined
        state.value = "idle"
        stopOutcome = "completed"
        notifyStopped()
        break
    }
  })

  watch([options.locale, () => options.enabled.value], async ([locale, enabled]) => {
    const generation = ++statusGeneration
    supported.value = false
    if (!enabled || !options.api) return
    try {
      const status = await options.api.status(locale)
      if (!disposed && generation === statusGeneration) supported.value = status.supported
    } catch { /* A capability probe cannot offer an unavailable speech service. */ }
  }, { immediate: true })

  watch([options.scope, options.locale, () => options.enabled.value, options.disabled], () => {
    cancel("system")
    error.value = undefined
  }, { flush: "sync" })

  // Edits around dictated text move its range; editing the text itself takes
  // ownership away from recognition so subsequent hypotheses cannot overwrite it.
  watch(options.draft, after => {
    const current = recording
    if (!current || current.draft === after) return
    const before = current.draft
    current.draft = after
    const [start, oldEnd, newEnd] = changedRange(before, after)
    const delta = newEnd - oldEnd
    if (oldEnd <= current.start) {
      current.start += delta
      current.end += delta
      return
    }
    if (start >= current.end) return
    // Prefix/suffix diffs can walk a matching character typed before the span
    // into the dictated range. When the span content remains an intact suffix
    // after the length change, treat the edit as strictly before recognition.
    const shift = after.length - before.length
    if (shift !== 0 && before.slice(current.start) === after.slice(current.start + shift)) {
      current.start += shift
      current.end += shift
      return
    }
    if (current.hasResult) cancel()
    else current.start = current.end = newEnd
  }, { flush: "sync" })

  async function beginStop(): Promise<Recording | undefined> {
    if (!recording) return undefined
    const current = recording
    if (state.value !== "stopping") {
      state.value = "stopping"
      try { await options.api?.stop(current.id) }
      catch { if (recording === current) fail("failed"); return undefined }
    }
    return current
  }

  async function stop(): Promise<"completed" | "cancelled" | "failed" | "idle"> {
    const current = recording
    if (!current) {
      if (stopOutcome === "cancelled") return "cancelled"
      if (stopOutcome === "failed") return "failed"
      if (stopOutcome === "completed") return "completed"
      return "idle"
    }
    // Register the waiter before awaiting the speech API so a synchronous
    // `ended`/`cancel` during `stop()` cannot resolve an empty waiter list.
    stopOutcome = undefined
    const finished = new Promise<void>(resolve => { stopWaiters.push(resolve) })
    if (state.value !== "stopping") {
      state.value = "stopping"
      try { await options.api?.stop(current.id) }
      catch {
        if (recording === current) fail("failed")
        await finished
        return stopOutcome === "cancelled" ? "cancelled" : "failed"
      }
    }
    await finished
    if (stopOutcome === "cancelled") return "cancelled"
    if (stopOutcome === "failed") return "failed"
    return "completed"
  }

  async function toggle(): Promise<void> {
    if (state.value === "stopping") return
    if (recording) {
      await beginStop()
      return
    }
    if (!visible.value || options.disabled() || !options.api) return
    const input = options.textarea.value
    const focused = input && input.ownerDocument.activeElement === input
    const current: Recording = {
      id: crypto.randomUUID(),
      start: focused ? input.selectionStart : options.draft.value.length,
      end: focused ? input.selectionEnd : options.draft.value.length,
      draft: options.draft.value,
      mentions: options.mentions.value,
      hasResult: false,
    }
    recording = current
    state.value = "starting"
    error.value = undefined
    levels.value = levels.value.map(() => 0)
    try {
      await options.api.start({ sessionId: current.id, locale: options.locale() })
      if (recording !== current) await options.api.cancel(current.id)
    } catch (reason) {
      if (recording !== current) return
      const code = typeof reason === "object" && reason && "code" in reason ? reason.code : undefined
      fail(code === "permission-denied" || code === "unavailable" || code === "no-speech" || code === "network" ? code : "failed")
    }
  }

  onScopeDispose(() => { disposed = true; statusGeneration++; cancel(); unsubscribe?.() })
  return { supported, visible, state, active, levels, error, toggle, stop, cancel }
}
