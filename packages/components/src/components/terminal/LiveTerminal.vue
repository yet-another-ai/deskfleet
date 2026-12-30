<script setup lang="ts">
import { useDocumentVisibility, useTimeoutFn, watchImmediate } from "@vueuse/core"
import { useConnectionResume } from "../../composables/useConnectionResume.ts"
import { computed, onBeforeUnmount, ref, shallowRef, useTemplateRef, watch } from "vue"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { useI18n } from "vue-i18n"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"
import { decodeTerminalBytes } from "../../services/terminal-client.ts"
import { useTerminalsStore, type TerminalAttachment } from "../../stores/terminals.ts"
import TerminalSurface from "./TerminalSurface.vue"
import ErrorNotice from "../common/ErrorNotice.vue"
import UiButton from "../common/UiButton.vue"
import { extractTerminalBufferText } from "./terminal-buffer.ts"

export type TerminalConnection = "connecting" | "replaying" | "connected" | "disconnected" | "ended" | "error"

const MAX_PENDING_INPUT = 4096
const INITIAL_RETRY_MS = 1_500
const MAX_RETRY_MS = 15_000

const props = withDefaults(defineProps<{
  terminalId: string
  readOnly?: boolean
  independent?: boolean
  /** Read the final buffer when the process exits; callers use it to quote a setup failure. */
  captureOutput?: boolean
  /** Surrounding Dockview/mobile tab is the visible active panel. */
  active?: boolean
}>(), { active: true })
/** The surrounding tab shows the connection and the title the running program reports. */
const emit = defineEmits<{
  connection: [state: TerminalConnection, label: string]
  title: [title: string]
  /** The terminal stopped and every output byte it produced is parsed into the buffer. */
  settled: [output: string]
}>()
const { t } = useI18n()
const terminals = useTerminalsStore()
const visibility = useDocumentVisibility()
const surface = useTemplateRef<InstanceType<typeof TerminalSurface>>("surface")

const attached = ref(false)
const connecting = ref(false)
const replayed = ref(false)
const evicted = ref(false)
const failure = shallowRef<unknown>(null)
const failureRelayDeniedReason = ref<RelayDeniedReason>()
const sessionStatus = ref<TerminalSummary["status"]>("running")
const exitCode = ref<number | undefined>()
const agentOwned = ref(false)

const error = computed(() => failure.value === null ? null : failure.value instanceof Error ? failure.value.message : String(failure.value))
const readonly = computed(() => Boolean(props.readOnly || agentOwned.value))
const writable = computed(() => !readonly.value && sessionStatus.value === "running")
const live = computed(() => writable.value && attached.value && replayed.value && !error.value && !evicted.value)

let size = { cols: 80, rows: 24 }
let syncedSize: { cols: number; rows: number } | null = null
let attachment: TerminalAttachment | null = null
let disposed = false
let retryAttempt = 0
let pendingInput = ""
let settled = false
const pendingWrites = ref(0)
/** The channel reported the terminal's final state after sending all of its output. */
const outputEnded = ref(false)

/** Report the final buffer only after replay, exit, and every queued write have all completed. */
function settle(): void {
  if (!props.captureOutput || disposed || settled || !replayed.value || !outputEnded.value || pendingWrites.value > 0) return
  settled = true
  emit("settled", snapshot())
}

/** Read the currently parsed buffer; callers capture a failure before unmounting the surface. */
function snapshot(): string {
  const terminal = surface.value?.terminal
  return terminal ? extractTerminalBufferText(terminal).text : ""
}
watch([replayed, outputEnded, pendingWrites], settle)

watchImmediate(() => terminals.sessions.find(terminal => terminal.id === props.terminalId), summary => {
  if (!summary) return
  agentOwned.value = summary.kind === "acp"
  if (summary.status !== "running") {
    sessionStatus.value = summary.status
    exitCode.value = summary.exitCode
  }
})

const connection = computed((): [TerminalConnection, string] => {
  if (error.value !== null) return ["error", error.value]
  if (evicted.value) return ["disconnected", t("terminal.takenOver")]
  if (connecting.value) return ["connecting", t("terminal.connecting")]
  if (attached.value && !replayed.value) return ["replaying", t("terminal.replaying")]
  if (sessionStatus.value === "interrupted") return ["ended", t(agentOwned.value ? "terminal.agentInterrupted" : "terminal.interrupted")]
  if (sessionStatus.value === "exited") return ["ended", exitCode.value === undefined ? t("terminal.ended") : t("terminal.exited", { code: exitCode.value })]
  return attached.value ? ["connected", t("terminal.connected")] : ["disconnected", t("terminal.disconnected")]
})
watchImmediate(connection, ([state, label]) => emit("connection", state, label))

const relayDenied = (active = attachment) => failureRelayDeniedReason.value ?? active?.relayDeniedReason()
const canRetry = () => !disposed && error.value !== null && !connecting.value && !relayDenied() && !evicted.value

function send(active: TerminalAttachment, operation: Promise<unknown>): void {
  void operation.catch(reason => { if (attachment === active) failed(reason, relayDenied(active)) })
}

function sendResize(active: TerminalAttachment): void {
  syncedSize = { cols: size.cols, rows: size.rows }
  send(active, active.resize(size.cols, size.rows))
}

const { start: scheduleResize, stop: cancelResize } = useTimeoutFn(() => {
  if (live.value && attachment) sendResize(attachment)
}, 100, { immediate: false })

const { start: startRetry, stop: stopRetry } = useTimeoutFn(() => {
  if (canRetry() && writable.value && visibility.value === "visible") void connect()
}, () => Math.min(INITIAL_RETRY_MS * 2 ** retryAttempt++, MAX_RETRY_MS), { immediate: false })

function scheduleReconnect(): void {
  stopRetry()
  if (canRetry() && writable.value && visibility.value === "visible") startRetry()
}

function reconnectNow(): void {
  stopRetry()
  retryAttempt = 0
  if (canRetry()) void connect()
}

function failed(reason: unknown, relayReason?: RelayDeniedReason): void {
  if (disposed) return
  failure.value = reason
  failureRelayDeniedReason.value = relayReason
  if (relayReason) pendingInput = ""
  scheduleReconnect()
}

watch(writable, isWritable => {
  if (!isWritable) { pendingInput = ""; cancelResize(); stopRetry() }
})

watch(live, isLive => {
  if (!isLive || !attachment) return
  retryAttempt = 0
  stopRetry()
  const active = attachment
  if (!syncedSize || syncedSize.cols !== size.cols || syncedSize.rows !== size.rows) sendResize(active)
  if (pendingInput) {
    const queued = pendingInput
    pendingInput = ""
    send(active, active.input(queued))
  }
})

watch(visibility, state => {
  if (state === "hidden") stopRetry()
  else reconnectNow()
})

async function connect(): Promise<void> {
  stopRetry()
  attachment?.detach()
  cancelResize()
  connecting.value = true
  attached.value = false
  replayed.value = false
  evicted.value = false
  settled = false
  pendingWrites.value = 0
  outputEnded.value = false
  failure.value = null
  failureRelayDeniedReason.value = undefined
  const known = terminals.sessions.find(terminal => terminal.id === props.terminalId)
  sessionStatus.value = known && known.status !== "running" ? known.status : "running"
  exitCode.value = known && known.status !== "running" ? known.exitCode : undefined
  const initialSize = writable.value ? { cols: size.cols, rows: size.rows } : undefined
  syncedSize = initialSize ? { ...initialSize } : null
  const active = terminals.attach(props.terminalId, (event, acknowledge) => {
    if (disposed || attachment !== active) { acknowledge(); return }
    if (event.kind === "reset") {
      replayed.value = false
      surface.value?.reset()
    } else if (event.kind === "output") {
      if (surface.value) {
        pendingWrites.value++
        surface.value.write(decodeTerminalBytes(event.data), () => { pendingWrites.value--; acknowledge(); settle() })
      } else acknowledge()
    } else if (event.kind === "ready") {
      replayed.value = true
      settle()
    } else if (event.kind === "exit") {
      sessionStatus.value = "exited"
      exitCode.value = event.exitCode
      outputEnded.value = true
      settle()
    } else if (event.kind === "hungup") {
      attached.value = false
    } else if (event.kind === "evicted") {
      attached.value = false
      connecting.value = false
      failure.value = null
      failureRelayDeniedReason.value = undefined
      evicted.value = true
      pendingInput = ""
      stopRetry()
      cancelResize()
      attachment = null
      active.detach()
    } else {
      attached.value = false
      failed(event.error, relayDenied(active))
      outputEnded.value = true
      settle()
    }
  }, { ...(props.independent ? { independent: true } : {}), ...initialSize })
  attachment = active
  try {
    const summary = await active.ready
    if (disposed || attachment !== active || evicted.value) return
    agentOwned.value = summary.kind === "acp"
    if (sessionStatus.value === "running") {
      sessionStatus.value = summary.status
      exitCode.value = summary.exitCode
    }
    attached.value = true
  } catch (reason) {
    if (!disposed && attachment === active) {
      connecting.value = false
      failed(reason, relayDenied(active))
    }
  } finally {
    if (!disposed && attachment === active) connecting.value = false
  }
}

function ready(next: { cols: number; rows: number }): void {
  size = next
  void connect()
}

function resize(next: { cols: number; rows: number }): void {
  size = next
  cancelResize()
  if (live.value) scheduleResize()
}

function input(data: string): void {
  if (!writable.value || !data) return
  if (live.value && attachment) { send(attachment, attachment.input(data)); return }
  if (evicted.value) return
  if (error.value !== null && !connecting.value && !relayDenied()) reconnectNow()
  if (!relayDenied() && pendingInput.length + data.length <= MAX_PENDING_INPUT) pendingInput += data
}

// Mobile PWAs and native WebViews freeze timers while the shell keeps running.
useConnectionResume(reconnectNow)

onBeforeUnmount(() => {
  disposed = true
  stopRetry()
  cancelResize()
  pendingInput = ""
  attachment?.detach()
})

defineExpose({ snapshot })
</script>

<template>
  <div class="flex min-h-0 min-w-0 flex-1 flex-col">
    <ErrorNotice
      v-if="failure !== null || evicted"
      class="m-2 shrink-0"
      :error="failure ?? undefined"
      :title="evicted ? t('terminal.takenOver') : t('terminal.disconnected')"
      :description="evicted ? t('terminal.takenOverDescription') : undefined"
      :relay-denied-reason="failureRelayDeniedReason"
    >
      <template v-if="evicted && sessionStatus === 'running'" #default>
        <UiButton
          size="sm"
          variant="primary"
          data-terminal-takeover
          :loading="connecting"
          @click="connect()"
        >
          {{ t(writable ? "terminal.takeOver" : "terminal.reconnect") }}
        </UiButton>
      </template>
    </ErrorNotice>
    <!-- Use overflow-clip so mobile focus-scroll cannot shift the surface with a stuck scrollTop. -->
    <div class="min-h-0 flex-1 overflow-clip bg-ui-terminal">
      <TerminalSurface
        ref="surface"
        defer-open
        tools
        :writable="writable"
        :interactive="live"
        :active="active"
        @ready="ready"
        @input="input"
        @resize="resize"
        @title="title => emit('title', title)"
      />
    </div>
  </div>
</template>
