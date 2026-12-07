<script setup lang="ts">
import { Check, Copy, Terminal } from "@lucide/vue"
import { useClipboard } from "@vueuse/core"
import { ref } from "vue"
import { trackAcquisitionConversion } from "@deskfleet/components/services/analytics.ts"

const props = defineProps<{
  title: string
  description: string
  command: string
  requirement: string
  href: string
  copy: { terminal: string; copyCommand: string; copied: string; copyFailed: string }
}>()
const { copy, copied, isSupported } = useClipboard({ source: () => props.command, legacy: true })
const failed = ref(false)

async function copyCommand() {
  failed.value = false
  try {
    await copy()
    trackAcquisitionConversion("marketing_install_command_copied", { title: props.title })
  } catch { failed.value = true }
}
</script>

<template>
  <div class="rounded-[20px] border border-home-edge bg-home-window-solid p-6 max-[560px]:p-4.5">
    <div>
      <h3 class="m-0 text-[20px] font-bold tracking-[-0.02em] text-home-ink">{{ title }}</h3>
      <p class="mt-2 mb-5 text-[15px] leading-[1.65] text-home-ink-2">{{ description }}</p>
    </div>
    <div class="overflow-hidden rounded-xl border border-home-edge bg-home-fill">
      <div class="flex items-center justify-between gap-3 border-b border-home-edge px-3.5 py-2.5 text-[12px] font-semibold text-home-ink-2">
        <span class="inline-flex items-center gap-[7px]"><Terminal :size="15" aria-hidden="true" />{{ props.copy.terminal }}</span>
        <button v-if="isSupported" type="button" class="inline-flex min-h-7 cursor-pointer items-center gap-[7px] rounded-md px-[7px] py-[3px] hover:bg-home-edge hover:text-home-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ui-focus" :aria-label="props.copy.copyCommand" @click="copyCommand">
          <Check v-if="copied" :size="15" aria-hidden="true" /><Copy v-else :size="15" aria-hidden="true" />
          <span aria-live="polite">{{ copied ? props.copy.copied : props.copy.copyCommand }}</span>
        </button>
      </div>
      <pre class="m-0 p-4.5 [font-family:var(--vp-font-family-mono)] text-[13px] leading-[1.8] whitespace-pre-wrap text-home-ink [overflow-wrap:anywhere] max-[560px]:p-3.5"><span class="text-home-ink-2 select-none" aria-hidden="true">$ </span><code class="font-inherit">{{ command }}</code></pre>
    </div>
    <p v-if="failed" role="status" class="m-0 mt-3.5 block text-[13px] leading-[1.6] text-home-ink-2">{{ props.copy.copyFailed }}</p>
    <a class="m-0 mt-3.5 block text-[13px] leading-[1.6] text-home-ink-2 hover:text-home-ink hover:underline hover:underline-offset-[3px]" :href="href">{{ requirement }} ↗</a>
  </div>
</template>
