<script setup lang="ts">
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { trackAcquisitionConversion } from "@deskfleet/components/services/analytics.ts"
import { ArrowUpRight, Download, Smartphone } from "@lucide/vue"
import { useQRCode } from "@vueuse/integrations/useQRCode"
import { computed } from "vue"
import PlatformIcon from "./PlatformIcon.vue"
import { findAndroidDownload, formatSize, releasesPage, type LatestRelease } from "./home-downloads.ts"
import { homeCopy } from "./home-locales.ts"

const props = defineProps<{ locale: AppLocale; release?: LatestRelease }>()
const t = computed(() => homeCopy[props.locale].install)
const iosUrl = "https://apps.apple.com/us/app/deskfleet/id6833434060"
const androidPlayUrl = "https://play.google.com/store/apps/details?id=ai.yetanother.deskfleet"
const androidFile = computed(() => findAndroidDownload(props.release))
const qrOptions = { width: 264, margin: 4, color: { dark: "#111111", light: "#ffffff" } }
const iosQr = useQRCode(iosUrl, qrOptions)
const androidQr = useQRCode(androidPlayUrl, qrOptions)
const downloads = computed(() => [
  { platform: "ios", title: "iOS", detail: "App Store", href: iosUrl, qr: iosQr.value, channel: "app_store",
    action: t.value.appStore, scan: t.value.scanIos, status: t.value.iosDevices },
  { platform: "android", title: "Android", detail: "Google Play", href: androidPlayUrl, qr: androidQr.value, channel: "google_play",
    action: t.value.googlePlay, scan: t.value.scanGooglePlay },
])
</script>

<template>
  <section class="mt-9 border-t border-home-edge pt-[30px]" aria-labelledby="mobile-downloads-title">
    <h3 id="mobile-downloads-title" class="m-0 text-[24px] font-bold leading-[1.3] tracking-[-0.02em] text-home-ink">{{ t.mobileTitle }}</h3>
    <p class="mt-2 mb-5 text-[15px] leading-[1.6] text-home-ink-2">{{ t.mobileLead }}</p>
    <div class="grid grid-cols-2 gap-4 max-[760px]:grid-cols-[minmax(0,1fr)]">
      <article v-for="item in downloads" :key="item.platform" class="grid grid-cols-[minmax(0,1fr)_132px] items-center gap-4 rounded-[20px] border border-home-edge bg-home-panel p-5 max-[360px]:gap-3 max-[360px]:p-4">
        <div class="flex h-full min-w-0 flex-col items-start">
          <div class="flex items-center gap-2.5">
            <span class="grid size-[38px] flex-none place-items-center rounded-xl bg-home-fill text-[22px]">
              <PlatformIcon v-if="item.platform === 'ios'" platform="macos" />
              <Smartphone v-else :size="22" aria-hidden="true" />
            </span>
            <div>
              <h4 class="m-0 text-[18px] font-bold leading-[1.4] text-home-ink">{{ item.title }}</h4>
              <p class="m-0 mt-0.5 text-[12px] text-home-ink-2">{{ item.detail }}</p>
            </div>
          </div>
          <p v-if="item.status" class="mt-3 mb-4 text-[12px] leading-[1.5] text-home-ink-2">{{ item.status }}</p>
          <a
            class="mt-auto inline-flex min-h-9 items-center gap-1.5 text-[14px] font-[650] leading-[1.5] text-home-ink no-underline hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ui-focus [&_svg]:flex-none"
            :href="item.href"
            @click="trackAcquisitionConversion('marketing_mobile_download_clicked', { os: item.platform, channel: item.channel })"
          >
            {{ item.action }}
            <ArrowUpRight :size="16" aria-hidden="true" />
          </a>
          <a
            v-if="item.platform === 'ios'"
            class="mt-0 inline-flex min-h-7 items-center gap-1.5 text-[13px] font-medium leading-[1.5] text-home-ink-2 no-underline hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ui-focus [&_svg]:flex-none"
            href="https://testflight.apple.com/join/p35j7ubC"
            @click="trackAcquisitionConversion('marketing_mobile_download_clicked', { os: 'ios', channel: 'testflight' })"
          >
            {{ t.testFlight }}
            <ArrowUpRight :size="16" aria-hidden="true" />
          </a>
          <template v-else>
            <a
              class="mt-0 inline-flex min-h-7 items-center gap-1.5 text-[13px] font-medium leading-[1.5] text-home-ink-2 no-underline hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ui-focus [&_svg]:flex-none"
              :href="androidFile?.url ?? releasesPage"
              @click="trackAcquisitionConversion('marketing_mobile_download_clicked', { os: 'android', channel: androidFile ? 'apk' : 'releases' })"
            >
              {{ androidFile ? `${t.downloadApk} (arm64)` : t.releases }}
              <Download v-if="androidFile" :size="16" aria-hidden="true" />
              <ArrowUpRight v-else :size="16" aria-hidden="true" />
            </a>
            <p v-if="androidFile && release" class="m-0 text-[12px] leading-[1.5] text-home-ink-2">
              v{{ release.version }} · {{ formatSize(androidFile.size, intlLocale(locale)) }}
            </p>
          </template>
        </div>
        <a
          class="block size-[132px] overflow-hidden rounded-xl bg-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ui-focus"
          :href="item.href"
          :aria-label="item.scan"
          @click="trackAcquisitionConversion('marketing_mobile_download_clicked', { os: item.platform, channel: 'qr' })"
        >
          <img v-if="item.qr" class="block h-full w-full" :src="item.qr" :alt="item.scan" width="132" height="132" />
        </a>
      </article>
    </div>
  </section>
</template>
