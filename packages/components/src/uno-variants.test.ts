import { createGenerator } from "unocss"
import { expect, test } from "vitest"
import config from "../uno.config.ts"

test("UnoCSS dark and light variants follow DeskFleet root and data-theme selectors", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate("dark:bg-ui-surface light:bg-ui-canvas", { preflights: false })

  expect(css).toContain(':is(:root.dark:not([data-theme="light"]), [data-theme="dark"]) .dark\\:bg-ui-surface')
  expect(css).toContain(':is(:root:not(.dark):not([data-theme="dark"]), [data-theme="light"]) .light\\:bg-ui-canvas')
})

test("UnoCSS supports hyphenated @container names, @max-[...] container queries, and pointer-coarse", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate([
    "@container/session-composer",
    "@max-[22rem]:gap-1",
    "@max-[36rem]/session-composer:flex-wrap",
    "pointer-coarse:min-h-11",
  ].join(" "), { preflights: false })

  expect(css).toMatch(/\.\\@container\\\/session-composer\{[^}]*container-type:inline-size;[^}]*container-name:session-composer;\}/)
  expect(css).toMatch(/@container\s+\(max-width:\s*22rem\)\s*\{\s*\.\\@max-\\\[22rem\\\]\\:gap-1\{/)
  expect(css).toMatch(/@container\s+session-composer\s+\(max-width:\s*36rem\)\s*\{\s*\.\\@max-\\\[36rem\\\]\\\/session-composer\\:flex-wrap\{flex-wrap:wrap;\}/)
  expect(css).toMatch(/@media\s*\(pointer:\s*coarse\)\s*\{\s*\.pointer-coarse\\:min-h-11\{/)
})

test("UnoCSS supports arbitrary transition-[...] lists and promoted UI shortcuts", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate([
    "transition-[translate,opacity]",
    "scrollbar-none",
    "titlebar-overlay-inset",
    "ui-dialog-overlay",
    "ui-dialog-content",
    "ui-card",
  ].join(" "), { preflights: false })

  expect(css).toContain("transition-property:translate,opacity;")
  expect(css).toContain(".scrollbar-none{scrollbar-width:none;}")
  expect(css).toContain(".scrollbar-none::-webkit-scrollbar{display:none;}")
  expect(css).toContain(".titlebar-overlay-inset{padding-right:calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 8px);}")
  expect(css).toMatch(/\.ui-dialog-content\{[^}]*transform:translate\(-50%,-50%\);/)
  expect(css).toContain(".ui-card>:where(li+li)")
})

test("UnoCSS isolates vendor pseudo-element selectors so they never merge with standard utilities", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate([
    "hidden",
    "[&::-webkit-details-marker]:hidden",
    "rounded-[3px]",
    "[&::-webkit-color-swatch]:rounded-[3px]",
    "[&::-moz-color-swatch]:rounded-[3px]",
  ].join(" "), { preflights: false })

  expect(css).toContain(".hidden{display:none;}")
  expect(css).toContain(".rounded-\\[3px\\]{border-radius:3px;}")
  expect(css).not.toMatch(/::-moz-color-swatch,\s*[^\n{]*\.rounded-\\\[3px\\\]/)
  expect(css).not.toMatch(/::-webkit-details-marker,\s*[^\n{]*\.hidden/)
})

test("UnoCSS orders arbitrary max-[...] media queries descending and min-[...] ascending by width", async () => {
  const uno = await createGenerator(config)
  const { css } = await uno.generate([
    "max-[440px]:px-2",
    "max-[1050px]:px-5",
    "max-[760px]:px-3",
    "max-[959px]:px-4",
    "min-[1024px]:py-6",
    "min-[640px]:py-3",
  ].join(" "), { preflights: false })

  const idxMax1050 = css.indexOf("@media (max-width: 1050px)")
  const idxMax959 = css.indexOf("@media (max-width: 959px)")
  const idxMax760 = css.indexOf("@media (max-width: 760px)")
  const idxMax440 = css.indexOf("@media (max-width: 440px)")
  expect(idxMax1050).toBeGreaterThanOrEqual(0)
  expect(idxMax1050).toBeLessThan(idxMax959)
  expect(idxMax959).toBeLessThan(idxMax760)
  expect(idxMax760).toBeLessThan(idxMax440)

  const idxMin640 = css.indexOf("@media (min-width: 640px)")
  const idxMin1024 = css.indexOf("@media (min-width: 1024px)")
  expect(idxMin640).toBeGreaterThanOrEqual(0)
  expect(idxMin640).toBeLessThan(idxMin1024)
})


