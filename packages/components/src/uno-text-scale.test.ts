import { createGenerator } from "unocss"
import { expect, test } from "vitest"
import config from "../uno.config.ts"

test("UnoCSS scales interface text sizes and length-based line heights via --ui-text-scale without scaling layout spacing", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate([
    "text-xs",
    "text-sm",
    "text-base",
    "text-lg",
    "text-2xl",
    "text-[10px]",
    "text-[11px]",
    "text-[13px]",
    "text-[15px]",
    "text-[1.75rem]",
    "text-[0.875em]",
    "text-[90%]",
    "leading-4",
    "leading-5",
    "leading-6",
    "leading-relaxed",
    "leading-[1.65]",
    "leading-none",
    "ui-button",
    "ui-menu-item",
    "ui-page-title",
    "ui-section-title",
    "p-4",
    "h-8",
    "w-44",
    "gap-3",
    "max-w-3xl",
  ].join(" "), { preflights: false })

  expect(css).toContain(".text-sm{font-size:calc(var(--text-sm-fontSize) * var(--ui-text-scale, 1));line-height:var(--un-leading, calc(var(--text-sm-lineHeight) * var(--ui-text-scale, 1)));}")
  expect(css).toContain(".text-xs{font-size:calc(var(--text-xs-fontSize) * var(--ui-text-scale, 1));line-height:var(--un-leading, calc(var(--text-xs-lineHeight) * var(--ui-text-scale, 1)));}")
  expect(css).toContain(".text-\\[13px\\]{font-size:calc(13px * var(--ui-text-scale, 1));}")
  expect(css).toContain(".text-\\[15px\\]{font-size:calc(15px * var(--ui-text-scale, 1));}")
  expect(css).toContain(".text-\\[1\\.75rem\\]{font-size:calc(1.75rem * var(--ui-text-scale, 1));}")
  expect(css).toContain(".leading-5{--un-leading:calc(var(--spacing) * 5 * var(--ui-text-scale, 1));line-height:calc(var(--spacing) * 5 * var(--ui-text-scale, 1));}")
  expect(css).toContain(".leading-6{--un-leading:calc(var(--spacing) * 6 * var(--ui-text-scale, 1));line-height:calc(var(--spacing) * 6 * var(--ui-text-scale, 1));}")
  expect(css).toContain(".ui-button{")
  expect(css).toContain("font-size:calc(13px * var(--ui-text-scale, 1));")

  // Relative em/% sizes and unitless line heights inherit scaling naturally and must not double-scale.
  expect(css).toContain(".text-\\[0\\.875em\\]{font-size:0.875em;}")
  expect(css).toContain(".text-\\[90\\%\\]{font-size:90%;}")
  expect(css).toContain(".leading-relaxed{--un-leading:var(--leading-relaxed);line-height:var(--leading-relaxed);}")
  expect(css).toContain(".leading-\\[1\\.65\\]{--un-leading:1.65;line-height:1.65;}")

  // Layout spacing and container dimensions must stay unscaled (no window zoom).
  expect(css).toContain(".p-4{padding:calc(var(--spacing) * 4);}")
  expect(css).toContain(".h-8{height:calc(var(--spacing) * 8);}")
  expect(css).toContain(".w-44{width:calc(var(--spacing) * 44);}")
  expect(css).toContain(".gap-3{gap:calc(var(--spacing) * 3);}")
  expect(css).toContain(".max-w-3xl{max-width:var(--container-3xl);}")
})
