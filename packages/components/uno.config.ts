import { defineConfig, presetWind4, transformerDirectives } from "unocss"

const colorNames = [
  "canvas",
  "sidebar",
  "surface",
  "control",
  "control-hover",
  "text",
  "text-muted",
  "text-faint",
  "border",
  "border-strong",
  "hover",
  "active",
  "badge",
  "accent",
  "action",
  "action-hover",
  "action-text",
  "action-disabled",
  "avatar",
  "avatar-text",
  "focus",
  "scrim",
  "success",
  "warning",
  "danger",
  "switch-thumb",
  "terminal",
  "desktop",
] as const

const SCALABLE_FONT_SIZE = /^(?:\d+(?:\.\d+)?(?:px|rem)|var\(--text-[\w-]+-fontSize\))$/
const TEXT_LINE_HEIGHT_VAR = /^var\(--un-leading,\s*(var\(--text-[\w-]+-lineHeight\))\)$/
const SPACING_LINE_HEIGHT = /^calc\(var\(--spacing\)\s*\*\s*\d+(?:\.\d+)?\)$/
const SCALABLE_LINE_HEIGHT = /^\d+(?:\.\d+)?(?:px|rem)$/

function scaleCssExpression(value: string): string {
  if (SPACING_LINE_HEIGHT.test(value)) {
    return value.replace(/\)$/, " * var(--ui-text-scale, 1))")
  }
  return `calc(${value} * var(--ui-text-scale, 1))`
}

// Buttons share a shape; each variant sets its colors. Utilities on the element still override the shortcut.
// Pressing a button settles it slightly; inert buttons stay still.
const interactive = "[&:not(:disabled,[aria-disabled=true])]"
const button =
  `app-no-drag inline-flex items-center justify-center gap-1.5 whitespace-nowrap squircle-lg border px-3 py-1.5 text-[13px] font-medium leading-5 cursor-pointer ui-motion ${interactive}:active:scale-[0.97] disabled:cursor-default [&[aria-disabled=true]]:cursor-default`

export default defineConfig({
  presets: [
    presetWind4({
      dark: {
        dark: ':is(:root.dark:not([data-theme="light"]), [data-theme="dark"])',
        light: ':is(:root:not(.dark):not([data-theme="dark"]), [data-theme="light"])',
      },
    }),
  ],
  transformers: [transformerDirectives()],
  variants: [
    {
      // Progressive enhancement: only devices whose primary pointer can hover hide-until-hover.
      name: "can-hover",
      match(matcher) {
        if (!matcher.startsWith("can-hover:")) return
        return { matcher: matcher.slice("can-hover:".length), parent: "@media (hover: hover)" }
      },
    },
    {
      // Max-width container query counterpart to presetWind4's `@[<min>]/<name>:` variant.
      // Must run before `breakpoints` (`order: -1`) so `@max-[...]:` is not split at `max-[...]:`.
      name: "container-max",
      order: -1,
      match(matcher) {
        const match = /^@max-\[([^\]]+)\](?:\/([\w-]+))?:(.*)$/.exec(matcher)
        if (!match) return
        const [, size, name, rest] = match
        return {
          matcher: rest,
          parent: `@container ${name ? `${name} ` : ""}(max-width: ${size})`,
        }
      },
    },
    {
      // Order arbitrary `min-[...]:` ascending and `max-[...]:` descending by pixel width
      // so narrower `max-[...]:` breakpoints override wider ones instead of sorting lexicographically.
      name: "arbitrary-media-width-order",
      order: -1,
      match(matcher) {
        const match = /^(min|max)-\[([^\]]+)\]:(.*)$/.exec(matcher)
        if (!match) return
        const [, dir, rawSize = "", rest = ""] = match
        const num = Number.parseFloat(rawSize)
        if (!Number.isFinite(num)) return
        const px = rawSize.endsWith("rem") ? num * 16 : rawSize.endsWith("px") ? num : Number.NaN
        if (!Number.isFinite(px)) return
        const order = dir === "min" ? Math.round(px) : 100_000 - Math.round(px)
        return {
          matcher: rest,
          handle: (input, next) => next({
            ...input,
            parent: `${input.parent ? `${input.parent} $$ ` : ""}@media (${dir}-width: ${rawSize})`,
            parentOrder: order,
          }),
        }
      },
    },
    {
      name: "pointer-coarse",
      match(matcher) {
        if (!matcher.startsWith("pointer-coarse:")) return
        return { matcher: matcher.slice("pointer-coarse:".length), parent: "@media (pointer: coarse)" }
      },
    },
  ],
  postprocess: [
    // Never merge vendor pseudo-element selectors (`::-webkit-*`, `::-moz-*`, etc.) into
    // comma-separated selector lists: an unrecognized vendor pseudo-element invalidates the
    // entire rule in other engines, breaking shared utilities like `.hidden` or `.border-0`.
    util => {
      if (util.selector && /::-[a-z]+-/.test(util.selector)) {
        util.noMerge = true
      }
    },
    // Keep `:hover` utilities behind `@media (hover: hover)` so touch taps never stick in hover
    // or get swallowed by WebKit when a hover rule reveals hidden controls.
    util => {
      if (util.selector && /(?<!\\):hover\b/.test(util.selector) && !util.parent?.includes("hover:")) {
        util.parent = util.parent ? `${util.parent} $$ @media (hover: hover)` : "@media (hover: hover)"
      }
    },
    // Scale interface typography with `--ui-text-scale` (default 1) without scaling
    // layout chrome or rem-based spacing. Relative `em`/`%` sizes and unitless
    // `line-height` values already inherit scaling from their computed font size.
    util => {
      for (const entry of util.entries) {
        const [prop, raw] = entry
        if (typeof raw !== "string" || raw.includes("--ui-text-scale")) continue
        if (prop === "font-size" && SCALABLE_FONT_SIZE.test(raw)) {
          entry[1] = scaleCssExpression(raw)
        } else if (prop === "line-height") {
          const textLeading = raw.match(TEXT_LINE_HEIGHT_VAR)
          if (textLeading) {
            entry[1] = `var(--un-leading, calc(${textLeading[1]} * var(--ui-text-scale, 1)))`
          } else if (SPACING_LINE_HEIGHT.test(raw) || SCALABLE_LINE_HEIGHT.test(raw)) {
            entry[1] = scaleCssExpression(raw)
          }
        } else if (prop === "--un-leading" && (SPACING_LINE_HEIGHT.test(raw) || SCALABLE_LINE_HEIGHT.test(raw))) {
          entry[1] = scaleCssExpression(raw)
        }
      }
    },
  ],
  content: {
    pipeline: {
      include: [/\.(vue|[jt]sx|mdx?|html)($|\?)/],
    },
  },
  theme: {
    font: { mono: "var(--ui-font-mono)" },
    colors: Object.fromEntries(colorNames.map((name) => [`ui-${name}`, `var(--ui-color-${name})`])),
    shadow: {
      "ui-card": "var(--ui-shadow-card)",
      "ui-raised": "var(--ui-shadow-raised)",
      "ui-glow": "var(--ui-shadow-glow)",
      "ui-popover": "var(--ui-shadow-popover)",
      "ui-dialog": "var(--ui-shadow-dialog)",
    },
  },
  shortcuts: {
    // Text
    "ui-page-title": "m-0 text-lg font-semibold",
    "ui-section-title": "m-0 text-[13px] font-semibold text-ui-text-muted",
    "ui-section-header": "mb-2 flex min-h-8 items-center justify-between gap-3",
    "ui-badge": "rounded-md bg-ui-badge px-1.5 text-xs leading-5 text-ui-text-muted",

    // Controls
    "ui-button": `${button} border-ui-border-strong bg-ui-control text-ui-text ${interactive}:hover:bg-ui-control-hover ${interactive}:active:bg-ui-active disabled:op-50`,
    "ui-button-primary": `${button} border-transparent bg-ui-action text-ui-action-text ${interactive}:hover:bg-ui-action-hover disabled:bg-ui-action-disabled disabled:text-ui-text-faint`,
    "ui-button-danger": `${button} border-ui-danger/30 bg-ui-danger/8 text-ui-danger ${interactive}:hover:border-ui-danger/45 ${interactive}:hover:bg-ui-danger/14 ${interactive}:active:bg-ui-danger/20 disabled:op-50`,
    "ui-button-ghost": `${button} border-transparent bg-transparent text-ui-text-muted ${interactive}:hover:bg-ui-hover ${interactive}:hover:text-ui-text ${interactive}:active:bg-ui-active disabled:op-40`,
    "ui-text-button":
      `${button} min-h-7 py-0.5 border-transparent bg-transparent px-2 text-ui-text-muted ${interactive}:hover:bg-ui-hover ${interactive}:hover:text-ui-text ${interactive}:active:bg-ui-active disabled:op-40`,
    "ui-input":
      "w-full min-w-0 rounded-lg border border-ui-border-strong bg-ui-control px-2.5 py-1.5 leading-5 text-ui-text select-text ui-motion duration-[var(--ui-duration-base)] [&:not(:disabled,[data-disabled],:focus-visible,:focus-within)]:hover:border-ui-text-faint focus-visible:border-ui-accent focus-visible:outline-none disabled:cursor-default disabled:op-50",
    "ui-switch":
      "relative h-5 w-9 shrink-0 cursor-pointer rounded-full bg-ui-border-strong ui-motion [&[aria-checked=true]]:bg-ui-accent disabled:op-50",
    "ui-switch-thumb":
      "absolute left-0.5 top-0.5 h-4 w-4 rounded-full bg-ui-switch-thumb",
    // A radio's ring; the checked item's ring tints, and its `ui-radio-dot` indicator springs in.
    "ui-radio":
      "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-ui-border-strong bg-ui-control ui-motion",
    "ui-radio-dot": "h-2 w-2 rounded-full bg-ui-accent",

    // Surfaces
    "ui-card":
      "overflow-hidden squircle-xl border border-ui-border-strong bg-ui-surface [&>:where(li+li)]:border-t [&>:where(li+li)]:border-ui-border-strong [&>:where(.ui-setting~.ui-setting)]:border-t [&>:where(.ui-setting~.ui-setting)]:border-ui-border-strong",
    "ui-card-row": "flex min-h-11 items-center gap-3 px-4 py-2",
    "ui-option-card":
      "flex w-full cursor-pointer items-center gap-3 squircle-xl border border-ui-border-strong bg-ui-surface px-4 py-3.5 text-left ui-motion duration-[var(--ui-duration-base)] enabled:hover:border-ui-border-strong enabled:hover:bg-ui-control-hover enabled:hover:shadow-ui-raised enabled:active:scale-[0.99] disabled:cursor-default",
    "ui-empty":
      "flex flex-col items-center gap-1 rounded-xl border border-dashed border-ui-border-strong bg-ui-surface/40 px-6 py-10 text-center",
    "ui-dialog":
      "max-w-[calc(100vw-2rem)] rounded-2xl border border-ui-border bg-ui-surface p-6 text-ui-text shadow-ui-dialog",
    "ui-dialog-overlay": "fixed top-[var(--app-viewport-top,0px)] right-0 bottom-auto left-0 z-50 h-[var(--app-viewport-height,100dvh)] bg-ui-scrim backdrop-blur-[3px] backdrop-saturate-120",
    "ui-dialog-content":
      "fixed top-[calc(var(--app-viewport-top,0px)+min(50%,var(--app-viewport-height,100dvh)/2))] left-1/2 z-50 max-h-[calc(var(--app-viewport-height,100dvh)-2rem)] overflow-y-auto [transform:translate(-50%,-50%)]",
    "ui-dialog-title": "m-0 text-base font-semibold",
    "ui-dialog-description": "m-0 mt-1.5 text-[13px] leading-relaxed text-ui-text-muted",
    "ui-dialog-actions": "mt-6 flex justify-end gap-2",
    "ui-menu": "rounded-xl border border-ui-border bg-ui-surface p-1 shadow-ui-popover",
    "ui-menu-item":
      "flex min-h-8 w-full cursor-pointer select-none items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[13px] text-ui-text outline-none ui-motion hover:bg-ui-hover focus:bg-ui-hover data-[highlighted]:bg-ui-hover disabled:cursor-default disabled:op-50 data-[disabled]:pointer-events-none data-[disabled]:cursor-default data-[disabled]:op-50",
    "ui-notice": "flex items-center gap-2 squircle-xl border px-3 py-2 text-[13px]",
    // A segmented control: the active segment is a raised pill that settles in (styles.css).
    "ui-segmented": "flex rounded-lg border border-ui-border bg-ui-hover p-1",
    "ui-segment":
      "cursor-pointer whitespace-nowrap rounded-md px-3 py-1.5 text-xs text-ui-text-muted ui-motion [&:not(.ui-segment-active):hover]:bg-ui-hover hover:text-ui-text enabled:active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-ui-accent",
    "ui-segment-active": "bg-ui-accent/12 text-ui-accent hover:bg-ui-accent/20 hover:text-ui-accent",

    // Status and progress. A status dot takes its color from `text-*`; add `ui-status-live` for running states.
    "ui-status-dot": "relative inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-current",
    "ui-meter": "h-1.5 overflow-hidden rounded-full bg-ui-hover",
    "ui-meter-fill": "h-full rounded-full",

    // Navigation
    "ui-nav-item": "flex min-h-8 items-center gap-2.5 rounded-lg py-1 [&:not(.ui-nav-active)]:text-ui-text ui-motion active:scale-[0.985] [&:not(.ui-nav-active):hover]:bg-ui-hover",
    "ui-nav-active": "bg-ui-accent/12 text-ui-accent hover:bg-ui-accent/20",
    // Underlined tabs; styles.css draws the underline, which grows in under `ui-tab-active`.
    "ui-tab-size": "min-w-0 max-w-60",
    "ui-tab": "ui-tab-size relative flex shrink-0 cursor-pointer items-center whitespace-nowrap text-ui-text-muted ui-motion hover:text-ui-text",
    "ui-tab-active": "text-ui-accent hover:text-ui-accent",
    "ui-avatar": "inline-flex shrink-0 items-center justify-center bg-ui-avatar text-xs font-semibold text-ui-avatar-text",
    "ui-context-trigger": "[-webkit-touch-callout:none] [&_a]:[-webkit-touch-callout:none] [&_button]:[-webkit-touch-callout:none]",

    // Reading spotlight — fixed padded highlight without dimming page brightness.
    "ui-reading-spotlight": "pointer-events-none fixed z-50 rounded-lg motion-reduce:transition-none!",
    "ui-reading-spotlight-under": "bg-[var(--ui-reading-spotlight-under-bg,rgb(240_197_52/10%))]",
    "ui-reading-spotlight-aside":
      "before:content-[''] before:absolute before:-left-6 before:block before:h-full before:w-1 before:rounded-[4px] before:bg-[var(--ui-reading-spotlight-aside-bg,var(--ui-color-accent))]",

    // Conversation virtualization and coarse-pointer action targets.
    "ui-conversation-history":
      "[content-visibility:auto] [contain-intrinsic-block-size:auto_24rem] [&.ui-conversation-input]:[contain-intrinsic-block-size:auto_5rem] print:[content-visibility:visible]",
    "workspace-touch-actions": "[&_a]:min-h-11 [&_a]:min-w-11 [&_button]:min-h-11 [&_button]:min-w-11",

    // Scrollbars: floating pill tracks shared by `UiScrollArea`.
    "scrollbar-none": "[scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    "ui-scrollbar":
      "z-20 flex touch-none select-none p-0.5 data-[orientation=vertical]:w-2.5 data-[orientation=horizontal]:h-2.5 data-[orientation=horizontal]:flex-col",
    "ui-scrollbar-thumb":
      "relative flex-1 rounded-full bg-ui-text-faint/50 ui-motion [.ui-scrollbar:hover>&]:bg-ui-text-faint/70",
  },
  rules: [
    // Continuous-curvature corners: falls back to `border-radius` and scales up 1.25x when `corner-shape: superellipse(1.4)` is supported.
    [/^squircle(?:-(.+))?$/, function* ([, size = "DEFAULT"], { theme, symbols }) {
      const radius = theme.radius?.[size] ?? (size.startsWith("[") && size.endsWith("]") ? size.slice(1, -1) : undefined)
      if (!radius) return
      yield { "border-radius": radius }
      yield {
        [symbols.parent]: "@supports (corner-shape: superellipse(1.4))",
        "border-radius": `calc(${radius} * 1.25)`,
        "corner-shape": "superellipse(1.4)",
      }
    }],
    // The shared interaction transition: state colors, elevation, and press scale.
    // `duration-*` and `ease-*` utilities set these variables, so they adjust it regardless of CSS order.
    // Dynamic hue mode overrides `--ui-motion-properties` to omit color properties and avoid per-frame transitions.
    ["ui-motion", {
      "transition-property": "var(--ui-motion-properties, color, background-color, border-color, outline-color, box-shadow, opacity, scale, rotate)",
      "transition-duration": "var(--un-duration, var(--ui-duration-fast))",
      "transition-timing-function": "var(--un-ease, var(--ui-ease-out))",
    }],
    // Frameless windows move by dragging these regions; controls inside opt out.
    ["app-drag", { "app-region": "drag", "-webkit-app-region": "drag" }],
    ["app-no-drag", { "app-region": "no-drag", "-webkit-app-region": "no-drag" }],
    // Reserve Windows/Linux native window-control overlay space in the rightmost title bar region.
    ["titlebar-overlay-inset", {
      "padding-right": "calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, 100vw) + 8px)",
    }],
    // Extend presetWind4 `@container/<name>` to accept hyphenated container names.
    [/^@container\/([\w-]+)(?:-(normal))?$/, ([, name = "", mode]) => ({
      "container-type": mode ?? "inline-size",
      "container-name": name,
    })],
    // Support arbitrary `transition-[...]` property lists (including `translate`, `scale`, and comma lists).
    [/^transition-\[([^\]]+)\]$/, ([, props = ""]) => ({
      "transition-property": props.replaceAll("_", " "),
      "transition-timing-function": "var(--un-ease, var(--default-transition-timingFunction, cubic-bezier(0.4, 0, 0.2, 1)))",
      "transition-duration": "var(--un-duration, var(--default-transition-duration, 150ms))",
    })],
  ],
})
