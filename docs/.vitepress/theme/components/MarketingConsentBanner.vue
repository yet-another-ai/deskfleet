<script setup lang="ts">
import { resolveSurfaceGoogleTagIds } from "@deskfleet/client/analytics-config"
import type { AppLocale } from "@deskfleet/client/i18n"
import { readStoredTelemetryConsent } from "@deskfleet/client/marketing-attribution"
import { setUserTelemetryConsent } from "@deskfleet/components/services/analytics.ts"
import { computed, onMounted, ref } from "vue"

const props = withDefaults(defineProps<{ locale?: AppLocale; forceVisible?: boolean }>(), {
  locale: "en-US",
  forceVisible: false,
})

const visible = ref(false)

const copy: Record<AppLocale, {
  message: string
  privacyLabel: string
  privacyHref: string
  accept: string
  decline: string
}> = {
  "en-US": {
    message: "We use optional analytics and campaign attribution to measure downloads and improve DeskFleet. Prompts, code, and files are never collected.",
    privacyLabel: "Privacy policy",
    privacyHref: "/privacy",
    accept: "Accept",
    decline: "Decline",
  },
  "zh-cmn-Hans-CN": {
    message: "我们使用可选的统计与推广归因来衡量下载转化并改进 DeskFleet。绝不收集提示词、代码或文件内容。",
    privacyLabel: "隐私政策",
    privacyHref: "/zh/privacy",
    accept: "同意",
    decline: "拒绝",
  },
  "ja-JP": {
    message: "ダウンロード計測と DeskFleet の改善のため、任意の分析とキャンペーンアトリビューションを使用しています。プロンプト、コード、ファイルは一切収集されません。",
    privacyLabel: "プライバシーポリシー",
    privacyHref: "/ja/privacy",
    accept: "同意する",
    decline: "拒否する",
  },
}

const t = computed(() => copy[props.locale] ?? copy["en-US"])

function hasConfiguredTelemetry(): boolean {
  if (props.forceVisible) return true
  const env = import.meta.env
  const googleIds = resolveSurfaceGoogleTagIds("docs", env)
  return Boolean(
    googleIds.gtmId
    || googleIds.gaMeasurementId
    || googleIds.googleAdsId
    || env.VITE_STATSIG_CLIENT_KEY?.trim(),
  )
}

onMounted(() => {
  if (!hasConfiguredTelemetry()) return
  visible.value = readStoredTelemetryConsent() === undefined
})

function choose(consented: boolean): void {
  setUserTelemetryConsent(consented)
  visible.value = false
}
</script>

<template>
  <aside
    v-if="visible"
    class="fixed inset-x-4 bottom-4 z-50 mx-auto flex max-w-[880px] flex-wrap items-center justify-between gap-x-5 gap-y-3 rounded-[14px] border border-[var(--vp-c-divider)] bg-[color-mix(in_srgb,var(--vp-c-bg-elv)_92%,transparent)] px-4 py-3 text-[var(--vp-c-text-1)] shadow-[0_14px_36px_-16px_rgba(0,0,0,0.28)] backdrop-blur-[16px]"
    role="region"
    aria-label="Analytics consent"
    data-consent-banner
  >
    <p class="m-0 flex-[1_1_360px] text-[13px] leading-[1.5] text-[var(--vp-c-text-2)]">
      {{ t.message }}
      <a class="ms-1.5 font-medium text-[var(--vp-c-text-1)] underline underline-offset-[3px]" :href="t.privacyHref">{{ t.privacyLabel }}</a>
    </p>
    <div class="flex shrink-0 items-center gap-2">
      <button type="button" class="h-8 cursor-pointer rounded-lg border border-[var(--vp-c-divider)] bg-[var(--vp-c-bg-soft)] px-3.5 text-[13px] font-semibold text-[var(--vp-c-text-1)] hover:border-[var(--vp-c-text-3)]" data-consent-decline @click="choose(false)">
        {{ t.decline }}
      </button>
      <button type="button" class="h-8 cursor-pointer rounded-lg border border-transparent bg-[var(--vp-button-brand-bg)] px-3.5 text-[13px] font-semibold text-[var(--vp-button-brand-text)] hover:bg-[var(--vp-button-brand-hover-bg)] hover:text-[var(--vp-button-brand-hover-text)]" data-consent-accept @click="choose(true)">
        {{ t.accept }}
      </button>
    </div>
  </aside>
</template>
