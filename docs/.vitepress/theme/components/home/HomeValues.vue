<script setup lang="ts">
import type { AppLocale } from "@deskfleet/client/i18n"
import { computed, ref } from "vue"
import { withBase } from "vitepress"
import { Ban, Code, FolderGit2, KeyRound, Laptop, LockKeyhole, ShieldCheck, Wrench } from "@lucide/vue"
import { useRevealOnce } from "./home-motion.ts"
import { homeCopy, homeLocalePath } from "./home-locales.ts"

const props = withDefaults(defineProps<{ locale?: AppLocale }>(), { locale: "en-US" })
const root = ref<HTMLElement>()
const shown = useRevealOnce(root, 0.15)
const t = computed(() => homeCopy[props.locale].values)

const repository = "https://github.com/yet-another-ai/deskfleet"
const tree = computed(() => {
  const labels = t.value.source.tree
  return [
    { path: "apps/desktop", label: labels.desktop },
    { path: "apps/web", label: labels.web },
    { path: "apps/daemon", label: labels.daemon },
    { path: "apps/server", label: labels.server },
    { path: "crates", label: labels.crates },
  ].map((row, index, rows) => ({ ...row, href: `${repository}/tree/main/${row.path}`, branch: index === rows.length - 1 ? "└─" : "├─" }))
})
const machineIcons = [FolderGit2, Wrench, KeyRound]
const guide = computed(() => withBase(homeLocalePath(props.locale, "/guide/agents")))
const privacy = computed(() => withBase(homeLocalePath(props.locale, "/privacy")))
</script>

<template>
  <section id="open" ref="root" class="home-section reveal pt-[clamp(110px,14vw,180px)] pb-10" :class="{ 'is-shown': shown }">
    <header class="mb-[clamp(32px,4vw,48px)] grid grid-cols-[minmax(0,1fr)_minmax(0,0.8fr)] items-end gap-x-12 gap-y-3 max-[960px]:grid-cols-1">
      <p class="home-kicker reveal-line col-span-full m-0" style="--line: 0">{{ t.kicker }}</p>
      <h2 class="home-display-title reveal-line" style="--line: 1">{{ t.title }}</h2>
      <p class="reveal-line m-0 mb-1.5 text-[clamp(17px,1.6vw,20px)] font-[550] leading-[1.45] text-balance text-home-ink-2" style="--line: 2">{{ t.subtitle }}</p>
    </header>

    <!-- Bento: open source spans the top; the two promises sit side by side below. -->
    <div class="grid grid-cols-2 gap-3.5 max-[960px]:grid-cols-1">
      <article class="reveal-line relative col-span-full grid grid-cols-[minmax(0,0.9fr)_minmax(0,1fr)] items-center gap-x-14 gap-y-7 overflow-hidden rounded-3xl border border-home-edge bg-home-panel bg-[radial-gradient(120%_70%_at_0%_0%,color-mix(in_srgb,var(--ui-color-action)_12%,transparent),transparent_60%)] p-8 max-[960px]:grid-cols-1 max-[960px]:px-7 max-[960px]:pt-6.5 max-[960px]:pb-7 max-[560px]:px-5 max-[560px]:pt-[22px] max-[560px]:pb-6" style="--line: 3">
        <div class="flex flex-col items-start">
          <div class="mb-4.5 flex w-full items-center justify-between">
            <span class="grid size-[38px] place-items-center rounded-[11px] bg-ui-action text-ui-action-text"><Code :size="20" :stroke-width="1.9" aria-hidden="true" /></span>
            <span class="rounded-full border border-home-edge px-2.5 py-1 [font-family:var(--vp-font-family-mono)] text-[12px] text-home-ink-2">Apache-2.0</span>
          </div>
          <h3 class="m-0 mb-2.5 text-[clamp(26px,3vw,36px)] font-[730] leading-[1.15] tracking-[-0.03em] text-balance [word-break:auto-phrase]">{{ t.source.title }}</h3>
          <p class="m-0 max-w-[520px] text-[15px] leading-[1.6] text-pretty text-home-ink-2">{{ t.source.body }}</p>
          <a class="group/vlink mt-auto pt-[22px] text-[13px] font-[650] hover:underline hover:underline-offset-4" :href="repository">{{ t.source.link }} <span class="inline-block text-ui-text-muted transition-[translate] duration-160 ease-out group-hover/vlink:translate-x-[3px] motion-reduce:transition-none" aria-hidden="true">→</span></a>
        </div>
        <!-- The real repository layout, each row linking to its source. -->
        <div class="w-full">
          <a class="block rounded-t-[14px] border border-b-0 border-home-edge bg-ui-sidebar px-4 py-3 [font-family:var(--vp-font-family-mono)] text-[13px] font-semibold text-home-ink" :href="repository">yet-another-ai/deskfleet</a>
          <ul class="m-0 list-none rounded-b-[14px] border border-home-edge bg-home-window p-2">
            <li v-for="row in tree" :key="row.path">
              <a class="flex items-baseline gap-2.5 rounded-lg px-2.5 py-2 transition-colors duration-160 ease-out hover:bg-home-fill motion-reduce:transition-none" :href="row.href">
                <span class="[font-family:var(--vp-font-family-mono)] text-[13px] text-ui-text-faint" aria-hidden="true">{{ row.branch }}</span>
                <span class="[font-family:var(--vp-font-family-mono)] text-[13px] text-home-ink">{{ row.path }}</span>
                <span class="ml-auto text-right text-[13px] text-home-ink-2 max-[560px]:hidden">{{ row.label }}</span>
              </a>
            </li>
          </ul>
        </div>
      </article>

      <article class="reveal-line relative flex flex-col items-start overflow-hidden rounded-3xl border border-home-edge bg-home-panel px-7 pt-6.5 pb-7 max-[560px]:px-5 max-[560px]:pt-[22px] max-[560px]:pb-6" style="--line: 4">
        <div class="mb-4.5 flex w-full items-center justify-between">
          <span class="grid size-[38px] place-items-center rounded-[11px] bg-home-fill text-home-ink"><Laptop :size="20" :stroke-width="1.9" aria-hidden="true" /></span>
        </div>
        <h3 class="m-0 mb-2.5 text-[21px] font-[730] leading-[1.25] tracking-[-0.02em] text-balance [word-break:auto-phrase]">{{ t.machines.title }}</h3>
        <p class="m-0 max-w-[520px] text-[15px] leading-[1.6] text-pretty text-home-ink-2">{{ t.machines.body }}</p>
        <!-- A machine holding what never leaves it. -->
        <div class="mt-[22px] w-full rounded-[14px] border border-home-edge bg-home-window">
          <div class="flex items-center gap-2 border-b border-home-edge px-3.5 py-2.5 text-[13px] font-[650]"><i class="size-[7px] rounded-full bg-ui-success" aria-hidden="true" />Studio Mac</div>
          <ul class="m-0 grid list-none gap-1.5 p-2.5">
            <li
              v-for="(row, i) in t.machines.rows"
              :key="row"
              class="flex min-h-9 items-center gap-[9px] rounded-[9px] border bg-home-fill px-2.5 py-1.5 text-[13px] [&_svg]:flex-none"
              :class="i === machineIcons.length - 1
                ? 'border-[color-mix(in_srgb,var(--ui-color-success)_40%,var(--home-edge))] text-home-ink [&>svg]:text-ui-success'
                : 'border-transparent text-home-ink-2'"
            >
              <component :is="machineIcons[i]" :size="15" :stroke-width="1.9" aria-hidden="true" />
              <span>{{ row }}</span>
              <span v-if="i === machineIcons.length - 1" class="ml-auto inline-flex items-center gap-[5px] rounded-full bg-ui-success/12 px-[9px] py-0.5 text-[11px] font-[650] whitespace-nowrap text-ui-success"><LockKeyhole :size="12" :stroke-width="2.2" aria-hidden="true" />{{ t.machines.badge }}</span>
            </li>
          </ul>
        </div>
        <a class="group/vlink mt-auto pt-[22px] text-[13px] font-[650] hover:underline hover:underline-offset-4" :href="guide">{{ t.machines.link }} <span class="inline-block text-ui-text-muted transition-[translate] duration-160 ease-out group-hover/vlink:translate-x-[3px] motion-reduce:transition-none" aria-hidden="true">→</span></a>
      </article>

      <article class="reveal-line relative flex flex-col items-start overflow-hidden rounded-3xl border border-home-edge bg-home-panel px-7 pt-6.5 pb-7 max-[560px]:px-5 max-[560px]:pt-[22px] max-[560px]:pb-6" style="--line: 5">
        <div class="mb-4.5 flex w-full items-center justify-between">
          <span class="grid size-[38px] place-items-center rounded-[11px] bg-home-fill text-home-ink"><ShieldCheck :size="20" :stroke-width="1.9" aria-hidden="true" /></span>
        </div>
        <h3 class="m-0 mb-2.5 text-[21px] font-[730] leading-[1.25] tracking-[-0.02em] text-balance [word-break:auto-phrase]">{{ t.data.title }}</h3>
        <p class="m-0 max-w-[520px] text-[15px] leading-[1.6] text-pretty text-home-ink-2">{{ t.data.body }}</p>
        <!-- Your work, kept apart from model training. -->
        <div class="mt-[22px] grid w-full grid-cols-[auto_minmax(40px,1fr)_auto] items-center rounded-[14px] border border-home-edge bg-home-window p-2.5" aria-hidden="true">
          <span class="grid gap-1.5"><span v-for="item in t.data.inputs" :key="item" class="flex min-h-9 items-center rounded-[9px] bg-home-fill px-3 py-1.5 text-[13px] font-[550] text-home-ink">{{ item }}</span></span>
          <span class="relative grid h-full place-items-center text-ui-danger before:absolute before:inset-x-2 before:top-1/2 before:z-0 before:border-t before:border-dashed before:border-ui-border-strong before:content-['']"><Ban :size="16" :stroke-width="2.2" class="relative box-content rounded-full bg-home-window p-1" /></span>
          <span class="flex min-h-9 items-center rounded-[9px] border border-dashed border-[color-mix(in_srgb,var(--ui-color-danger)_55%,var(--home-edge))] bg-transparent px-3 py-1.5 text-[13px] font-[550] text-ui-danger line-through decoration-[1.5px]">{{ t.data.output }}</span>
        </div>
        <a class="group/vlink mt-auto pt-[22px] text-[13px] font-[650] hover:underline hover:underline-offset-4" :href="privacy">{{ t.data.link }} <span class="inline-block text-ui-text-muted transition-[translate] duration-160 ease-out group-hover/vlink:translate-x-[3px] motion-reduce:transition-none" aria-hidden="true">→</span></a>
      </article>
    </div>
  </section>
</template>
