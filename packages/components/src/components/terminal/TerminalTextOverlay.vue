<script setup lang="ts">
import { Check, Copy, X } from "@lucide/vue"
import { useTimeoutFn } from "@vueuse/core"
import type { Terminal } from "@xterm/xterm"
import { computed, nextTick, onMounted, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { TerminalColors } from "@deskfleet/client/terminal-theme"
import { extractTerminalBufferText } from "./terminal-buffer.ts"

const props = defineProps<{
  terminal: Terminal
  fontFamily: string
  theme: TerminalColors
}>()
const emit = defineEmits<{ close: [] }>()
const { t } = useI18n()

const root = useTemplateRef<HTMLDivElement>("root")
const scroller = useTemplateRef<HTMLDivElement>("scroller")
const textContent = useTemplateRef<HTMLPreElement>("textContent")
const snapshot = ref(extractTerminalBufferText(props.terminal, props.theme))
const hasText = computed(() => snapshot.value.text.length > 0)
const copyState = ref<"idle" | "copied" | "failed">("idle")
const statusMessage = computed(() =>
  copyState.value === "copied" ? t("agent.copied") : copyState.value === "failed" ? t("terminal.copyFailed") : "",
)
const { start: scheduleStatusReset, stop: cancelStatusReset } = useTimeoutFn(() => {
  copyState.value = "idle"
}, 1500, { immediate: false })

watch(() => props.theme, (theme) => {
  snapshot.value = extractTerminalBufferText(props.terminal, theme)
})

function selectedOverlayText(): string {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || !textContent.value) return ""
  const { anchorNode, focusNode } = selection
  if (!anchorNode || !focusNode) return ""
  if (!textContent.value.contains(anchorNode) && !textContent.value.contains(focusNode)) return ""
  return selection.toString()
}

async function copy(): Promise<void> {
  const value = selectedOverlayText() || snapshot.value.text
  if (!value) return
  cancelStatusReset()
  try {
    if (typeof navigator.clipboard?.writeText !== "function") throw new Error("Clipboard unavailable")
    await navigator.clipboard.writeText(value)
    copyState.value = "copied"
  } catch {
    copyState.value = "failed"
  }
  scheduleStatusReset()
}

onMounted(async () => {
  snapshot.value = extractTerminalBufferText(props.terminal, props.theme)
  await nextTick()
  const el = scroller.value
  if (el && snapshot.value.lines.length > 0) {
    el.scrollTop = snapshot.value.atBottom
      ? el.scrollHeight
      : Math.round(el.scrollHeight * (snapshot.value.anchorLine / snapshot.value.lines.length))
  }
  root.value?.focus({ preventScroll: true })
})
</script>

<template>
  <div
    ref="root"
    role="region"
    tabindex="-1"
    :aria-label="t('terminal.textSelectMode')"
    data-terminal-text-overlay
    class="absolute inset-0 z-20 flex min-h-0 flex-col outline-none"
    :style="{ backgroundColor: theme.background, color: theme.foreground }"
    @keydown.esc.prevent.stop="emit('close')"
    @pointerdown.stop
    @touchstart.stop
    @touchmove.stop
    @touchend.stop
  >
    <div class="flex shrink-0 items-center gap-2 border-b border-ui-border bg-ui-surface px-2.5 py-1.5 text-xs text-ui-text">
      <span class="min-w-0 flex-1 truncate text-ui-text-muted">{{ t('terminal.textSelectHint') }}</span>
      <span
        role="status"
        class="shrink-0 text-[11px] ui-motion"
        :class="[statusMessage ? 'opacity-100' : 'opacity-0', copyState === 'failed' ? 'text-ui-danger' : 'text-ui-text-muted']"
      >{{ statusMessage }}</span>
      <button
        v-if="hasText"
        type="button"
        data-terminal-overlay-copy
        class="inline-flex min-h-6 min-w-6 shrink-0 items-center gap-1 rounded px-2 py-0.5 text-xs text-ui-text ui-motion hover:bg-ui-hover"
        :aria-label="t('terminal.copyAll')"
        :title="t('terminal.copyAll')"
        :data-copied="copyState === 'copied' ? '' : undefined"
        :data-failed="copyState === 'failed' ? '' : undefined"
        @pointerdown.prevent
        @click="copy"
      >
        <component :is="copyState === 'copied' ? Check : Copy" :size="13" aria-hidden="true" />
        <span>{{ t('terminal.copyRequested') }}</span>
      </button>
      <button
        type="button"
        data-terminal-overlay-close
        class="inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded px-1.5 text-xs text-ui-text-muted ui-motion hover:bg-ui-hover hover:text-ui-text"
        :aria-label="t('terminal.closeTextSelect')"
        :title="t('terminal.closeTextSelect')"
        @click="emit('close')"
      >
        <X :size="14" aria-hidden="true" />
      </button>
    </div>

    <div ref="scroller" data-terminal-overlay-scroller class="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
      <pre
        v-if="hasText"
        ref="textContent"
        data-terminal-overlay-text
        class="terminal-overlay-text m-0 select-text whitespace-pre-wrap break-words text-[13px] leading-[1.2]"
        :style="{ fontFamily, '--terminal-selection-bg': theme.selectionBackground }"
      ><template v-for="(line, lineIndex) in snapshot.styledLines" :key="lineIndex"><template v-for="(run, runIndex) in line" :key="runIndex"><span v-if="run.style" :style="run.style">{{ run.text }}</span><template v-else>{{ run.text }}</template></template><template v-if="lineIndex < snapshot.styledLines.length - 1">{{ "\n" }}</template></template></pre>
      <p v-else class="m-0 text-xs opacity-60">{{ t('terminal.textSelectEmpty') }}</p>
    </div>
  </div>
</template>

<style scoped>
.terminal-overlay-text {
  user-select: text;
  -webkit-user-select: text;
  -webkit-touch-callout: default;
}

.terminal-overlay-text ::selection,
.terminal-overlay-text::selection {
  background-color: var(--terminal-selection-bg);
}
</style>
