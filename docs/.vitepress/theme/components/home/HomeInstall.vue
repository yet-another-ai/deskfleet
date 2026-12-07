<script setup lang="ts">
import { intlLocale, type AppLocale } from "@deskfleet/client/i18n"
import { computed, onMounted, ref } from "vue"
import { useAsyncState } from "@vueuse/core"
import { withBase } from "vitepress"
import DownloadCard from "./DownloadCard.vue"
import HomeMobileDownloads from "./HomeMobileDownloads.vue"
import InstallCommand from "./InstallCommand.vue"
import InstallMethodIcon from "./InstallMethodIcon.vue"
import PlatformIcon from "./PlatformIcon.vue"
import SegmentedControl from "./SegmentedControl.vue"
import { useRevealOnce } from "./home-motion.ts"
import { desktopInstallMethods, fetchLatestRelease, findDownload, findLinuxPackage, findNixDownload, formatSize, releasesPage, type DesktopInstallMethod, type InstallMode, type InstallPlatform } from "./home-downloads.ts"
import { homeCopy, homeLocalePath } from "./home-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const t = computed(() => homeCopy[props.locale].install)
const root = ref<HTMLElement>()
const shown = useRevealOnce(root, 0.15)
const mode = ref<InstallMode>("desktop")
const platform = ref<InstallPlatform>("macos")
const preferredMethods = ref<Record<InstallPlatform, DesktopInstallMethod>>({ macos: "homebrew", windows: "installer", linux: "installer" })
const platforms: { value: InstallPlatform; label: string }[] = [{ value: "macos", label: "macOS" }, { value: "windows", label: "Windows" }, { value: "linux", label: "Linux" }]
const modes = computed<{ value: InstallMode; label: string }[]>(() => [{ value: "desktop", label: t.value.desktop }, { value: "headless", label: t.value.headless }])
const guide = computed(() => withBase(homeLocalePath(props.locale, "/guide/getting-started")))
const { state: release, isLoading, executeImmediate: loadRelease } = useAsyncState(fetchLatestRelease, undefined, { immediate: false })
const availableMethods = computed(() => desktopInstallMethods(release.value, platform.value))
const method = computed({
  get: () => availableMethods.value.includes(preferredMethods.value[platform.value])
    ? preferredMethods.value[platform.value] : availableMethods.value[0],
  set: (value: DesktopInstallMethod) => { preferredMethods.value[platform.value] = value },
})
const methodOptions = computed(() => availableMethods.value.map(value => ({
  value,
  label: value === "homebrew" ? t.value.homebrew : value === "nix" ? t.value.nix
    : value === "aur" ? t.value.aur
    : value === "deb" ? t.value.deb
    : value === "rpm" ? t.value.rpm
    : value === "archive" ? ".tar.gz"
    : platform.value === "macos" ? ".dmg" : platform.value === "linux" ? t.value.appImage : ".exe",
})))
const command = computed(() => {
  if (mode.value !== "desktop") return undefined
  if (method.value === "homebrew") return {
    title: t.value.homebrewTitle,
    description: t.value.homebrewDescription,
    value: "brew install --cask yet-another-ai/tap/deskfleet",
    requirement: t.value.homebrewRequirement,
    href: "https://brew.sh/",
  }
  if (method.value === "aur") return {
    title: t.value.aurTitle,
    description: t.value.aurDescription,
    value: "yay -S deskfleet-bin",
    requirement: t.value.aurRequirement,
    href: "https://aur.archlinux.org/packages/deskfleet-bin",
  }
  const nix = findNixDownload(release.value)
  if (method.value === "nix" && nix) return {
    title: t.value.nixTitle,
    description: t.value.nixDescription,
    value: `nix profile add '${nix.url}'`,
    requirement: t.value.nixRequirement,
    href: "https://nixos.org/download/",
  }
  return undefined
})
const downloadFormat = computed(() => mode.value === "desktop" && method.value === "archive" ? "archive" : "installer")
const description = computed(() => {
  if (mode.value === "headless") return platform.value === "windows" ? t.value.headlessWindowsDescription : t.value.headlessDescription
  if (platform.value === "macos") return t.value.dmgDescription
  if (platform.value === "windows") return t.value.windowsDescription
  if (method.value === "deb") return t.value.debDescription
  if (method.value === "rpm") return t.value.rpmDescription
  return method.value === "archive" ? t.value.desktopArchiveDescription : t.value.appImageDescription
})
const formatLocale = computed(() => intlLocale(props.locale))
const releaseSummary = computed(() => release.value && `v${release.value.version} · ${new Intl.DateTimeFormat(formatLocale.value, { dateStyle: "medium" }).format(new Date(release.value.publishedAt))}`)
const downloadTitle = computed(() => {
  const product = mode.value === "desktop" ? "DeskFleet" : t.value.daemon
  const system = platforms.find(item => item.value === platform.value)!.label
  return t.value.downloadTitle.replace("{product}", product).replace("{system}", system)
})
const packageFormat = computed(() => {
  if (mode.value === "headless") return t.value.tarArchive
  if (method.value === "deb") return ".deb"
  if (method.value === "rpm") return ".rpm"
  if (method.value === "archive") return t.value.tarArchive
  if (platform.value === "macos") return t.value.dmgInstaller
  if (platform.value === "windows") return t.value.installer
  return "AppImage"
})
const primary = computed(() => {
  const file = mode.value === "desktop" && (method.value === "deb" || method.value === "rpm")
    ? findLinuxPackage(release.value, method.value, "x64")
    : findDownload(release.value, mode.value, platform.value, platform.value === "macos" ? "arm64" : "x64", downloadFormat.value)
  return {
    title: downloadTitle.value,
    detail: `${packageFormat.value} · ${platform.value === "macos" ? "Apple Silicon" : "x64"}`,
    href: file?.url ?? releasesPage,
    file: file && `${file.name} · ${formatSize(file.size, formatLocale.value)}`,
  }
})
const alternatives = computed(() => {
  const macos = platform.value === "macos"
  if (platform.value === "windows") return []
  const file = mode.value === "desktop" && (method.value === "deb" || method.value === "rpm")
    ? findLinuxPackage(release.value, method.value, "arm64")
    : findDownload(release.value, mode.value, platform.value, macos ? "x64" : "arm64", downloadFormat.value)
  if (macos && !file) return []
  return [{
    title: downloadTitle.value,
    detail: `${packageFormat.value} · ${macos ? "Intel" : "arm64"}`,
    href: file?.url ?? releasesPage,
    file: file && formatSize(file.size, formatLocale.value),
  }]
})
onMounted(() => {
  void loadRelease()
  if (/Windows/i.test(navigator.userAgent)) platform.value = "windows"
  else if (/Linux/i.test(navigator.userAgent) && !/Android/i.test(navigator.userAgent)) platform.value = "linux"
})
</script>

<template>
  <section
    id="get-deskfleet"
    ref="root"
    class="reveal scroll-mt-[calc(var(--vp-nav-height)-40px)] px-6 pt-[clamp(96px,12vw,150px)] pb-[clamp(80px,10vw,120px)] max-[560px]:px-4"
    :class="{ 'is-shown': shown }"
  >
    <div class="mx-auto max-w-[780px]">
      <img
        class="reveal-line mb-8 rounded-2xl shadow-[0_14px_30px_-12px_var(--home-shadow)]"
        style="--line: 0"
        :src="withBase('/logo.svg')"
        alt=""
        width="64"
        height="64"
      />
      <p class="home-kicker reveal-line" style="--line: 1">{{ t.kicker }}</p>
      <h2 class="home-heading reveal-line" style="--line: 2">{{ t.title }}</h2>
      <p class="reveal-line mt-3.5 mb-8 max-w-[580px] text-[18px] leading-[1.55] text-home-ink-2" style="--line: 3">{{ t.lead }}</p>
      <div class="reveal-line mb-3.5 grid justify-items-start gap-2.5" style="--line: 4">
        <SegmentedControl v-model="mode" class="w-full" :options="modes" :label="t.mode" />
        <div class="flex w-full flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <SegmentedControl v-model="platform" class="max-[560px]:w-full" :options="platforms" size="small" :label="t.platform">
            <template #icon="{ value }"><PlatformIcon :platform="value" /></template>
          </SegmentedControl>
          <span
            v-if="mode !== 'desktop' || (method !== 'homebrew' && method !== 'aur')"
            class="inline-flex min-h-5 items-center gap-2 text-[13px] font-semibold text-home-ink-2 tabular-nums"
            aria-live="polite"
          >
            <i
              class="size-[7px] flex-none rounded-full transition-[background-color,opacity] duration-300 ease-out motion-reduce:transition-none"
              :class="releaseSummary
                ? 'bg-ui-success opacity-100 shadow-[0_0_0_3px_color-mix(in_srgb,var(--ui-color-success)_22%,transparent)]'
                : 'bg-home-ink-2 opacity-40'"
              aria-hidden="true"
            />
            {{ releaseSummary ? `${t.latestRelease} · ${releaseSummary}` : isLoading ? t.checkingRelease : t.downloadAvailability }}
          </span>
        </div>
        <SegmentedControl
          v-if="mode === 'desktop' && methodOptions.length > 1"
          v-model="method"
          class="max-[560px]:max-w-full max-[560px]:overflow-x-auto"
          :options="methodOptions"
          size="small"
          :label="t.method"
        >
          <template #icon="{ value }"><InstallMethodIcon :method="value" :platform="platform" /></template>
        </SegmentedControl>
      </div>
      <Transition
        mode="out-in"
        enter-active-class="transition-[opacity,translate] duration-160 ease-out motion-reduce:transition-none"
        leave-active-class="transition-[opacity,translate] duration-160 ease-out motion-reduce:transition-none"
        enter-from-class="translate-y-[5px] opacity-0"
        leave-to-class="translate-y-[5px] opacity-0"
      >
        <div :key="`${mode}-${platform}-${method}`" class="grid grid-cols-[minmax(0,1fr)] gap-3">
          <InstallCommand v-if="command" :title="command.title" :description="command.description" :command="command.value" :requirement="command.requirement" :href="command.href" :copy="t" />
          <template v-else>
            <p class="my-1 text-[15px] leading-[1.65] text-home-ink-2">{{ description }}</p>
            <DownloadCard primary :href="primary.href" :title="primary.title" :detail="primary.detail" :file="primary.file" :platform="platform" :action="primary.file ? t.download : t.releases" />
            <div v-if="alternatives.length" class="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-3">
              <DownloadCard v-for="download in alternatives" :key="download.detail" :href="download.href" :title="download.title" :detail="download.detail" :file="download.file" :platform="platform" :action="download.file ? t.download : t.releases" />
            </div>
          </template>
        </div>
      </Transition>
      <HomeMobileDownloads :locale="locale" :release="release" />
      <p class="reveal-line mt-[26px] flex flex-wrap gap-6 text-[14px] font-[650] [&_a:hover]:underline [&_a:hover]:underline-offset-4" style="--line: 5">
        <a :href="guide">{{ t.guide }} →</a>
        <a :href="releasesPage">{{ t.allDownloads }} →</a>
        <a href="https://github.com/yet-another-ai/deskfleet">{{ t.repository }} →</a>
        <a href="https://discord.gg/YmxPdN4HvD" target="_blank" rel="noreferrer">{{ t.discord }} →</a>
        <a href="https://x.com/askdeskfleet" target="_blank" rel="noreferrer">{{ t.x }} →</a>
      </p>
    </div>
  </section>
</template>
