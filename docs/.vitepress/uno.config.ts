import { mergeConfigs } from "unocss"
import baseConfig from "../../packages/components/uno.config.ts"

export default mergeConfigs([
  baseConfig,
  {
    theme: {
      colors: {
        "home-ink": "var(--home-ink)",
        "home-ink-2": "var(--home-ink-2)",
        "home-edge": "var(--home-edge)",
        "home-fill": "var(--home-fill)",
        "home-panel": "var(--home-panel)",
        "home-window": "var(--home-window)",
        "home-window-solid": "var(--home-window-solid)",
      },
    },
    rules: [
      ["ease-home", { "--un-ease": "var(--home-ease)", "transition-timing-function": "var(--home-ease)" }],
    ],
    shortcuts: {
      "home-section": "mx-auto w-[min(1180px,calc(100%-48px))] max-[560px]:w-[calc(100%-32px)]",
      "home-kicker": "m-0 mb-3 text-[13px] font-[650] uppercase tracking-[0.08em] text-ui-text-muted",
      "home-heading":
        "m-0 text-[clamp(32px,4.4vw,48px)] font-[750] leading-[1.08] tracking-[-0.03em] text-balance text-home-ink",
      "home-display-title":
        "m-0 text-[clamp(36px,5vw,60px)] font-[780] leading-[1.04] tracking-[-0.045em] text-balance [word-break:auto-phrase]",
      "home-button":
        "inline-flex h-[46px] items-center justify-center gap-2 rounded-[23px] border border-home-edge bg-home-panel px-6 text-[15px] font-[650] text-home-ink no-underline backdrop-blur-[18px] transition-[translate,background-color] duration-160 ease-out hover:-translate-y-px hover:bg-[color-mix(in_srgb,var(--home-ink)_8%,var(--home-panel))] focus-visible:outline-2 focus-visible:outline-offset-[3px] focus-visible:outline-ui-focus motion-reduce:transition-none",
      "home-button--solid": "border-transparent bg-ui-action text-ui-action-text hover:bg-ui-action-hover",
    },
  },
])
