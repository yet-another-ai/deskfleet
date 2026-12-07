<script setup lang="ts">
import { Download } from "@lucide/vue"
import { trackAcquisitionConversion } from "@deskfleet/components/services/analytics.ts"
import PlatformIcon from "./PlatformIcon.vue"
import type { InstallPlatform } from "./home-downloads.ts"

const props = defineProps<{
  href: string
  title: string
  detail: string
  file?: string
  platform: InstallPlatform
  action: string
  primary?: boolean
}>()

function onDownloadClick(): void {
  trackAcquisitionConversion("marketing_download_clicked", {
    os: props.platform,
    detail: props.detail,
    primary: Boolean(props.primary),
  })
}
</script>

<template>
  <a
    class="group/download flex items-center gap-4 overflow-hidden rounded-[20px] border text-home-ink no-underline backdrop-blur-[18px] transition-[translate,border-color,box-shadow] duration-200 ease-home hover:-translate-y-0.5 hover:border-ui-text-faint hover:shadow-[0_16px_36px_-20px_var(--home-shadow)] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus motion-reduce:transition-none"
    :class="primary
      ? 'border-[color-mix(in_srgb,var(--ui-color-text)_24%,var(--home-edge))] bg-home-panel bg-[linear-gradient(120deg,var(--home-fill),transparent_65%)] py-[22px] pr-[22px] pl-6 max-[560px]:flex-wrap max-[560px]:p-4.5'
      : 'border-home-edge bg-home-panel py-4 pr-4 pl-4.5'"
    :href="href"
    @click="onDownloadClick"
  >
    <span
      class="grid flex-none place-items-center"
      :class="primary
        ? 'size-14 rounded-2xl bg-home-window-solid text-[26px] shadow-[0_6px_18px_-8px_var(--home-shadow)]'
        : 'size-11 rounded-[14px] bg-home-fill text-[20px]'"
    ><PlatformIcon :platform="platform" /></span>
    <span class="grid min-w-0 flex-1 gap-0.5">
      <span class="font-bold tracking-[-0.01em]" :class="primary ? 'text-[19px]' : 'text-[16px]'">{{ title }}</span>
      <span class="text-[14px] text-home-ink-2">{{ detail }}</span>
      <span
        class="mt-1 truncate [font-family:var(--vp-font-family-mono)] text-[12px] text-home-ink-2 transition-opacity duration-300 motion-reduce:transition-none"
        :class="file ? 'opacity-85' : 'opacity-0'"
      >{{ file ?? ' ' }}</span>
    </span>
    <span
      class="inline-flex min-w-10 flex-none items-center justify-center gap-2 font-[650] [&_svg]:transition-[translate] [&_svg]:duration-200 [&_svg]:ease-home group-hover/download:[&_svg]:translate-y-0.5 motion-reduce:[&_svg]:transition-none"
      :class="primary
        ? 'h-[46px] rounded-[23px] bg-ui-action pr-[22px] pl-4.5 text-[15px] text-ui-action-text max-[560px]:w-full'
        : 'h-10 rounded-[20px] bg-home-fill px-3 text-[14px]'"
    >
      <Download :size="18" aria-hidden="true" />
      <span :class="!primary && 'hidden'">{{ action }}</span>
    </span>
  </a>
</template>
