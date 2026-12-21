import type { AppIconVariant } from "@deskfleet/client/app-icon"
import { defineKey } from "injeca"
import type { Component, ShallowRef } from "vue"

export interface UiThemeContribution {
  readonly id: string
  /** Localized display label shown in Appearance Settings. */
  readonly label: () => string
  /** Optional seasonal activation predicate; used when the user selects `"auto"`. */
  readonly isSeasonalActive?: (date?: Date) => boolean
  /** Higher priority wins when multiple seasonal themes match concurrently. */
  readonly priority?: number
  /** Brand logo override: either a static asset URL or a Vue component receiving `{ size, decorative }`. */
  readonly brandLogo?: string | Component
  /** Working spinner component override receiving `{ size, strokeWidth, ariaLabel }`. */
  readonly workingIndicator?: Component
  /** Browser tab SVG favicon asset URL override. */
  readonly favicon?: string
  /** Optional pre-bundled native mobile app icon variant (iOS alternate icon / Android launcher alias). */
  readonly nativeAppIcon?: AppIconVariant
}

export interface ThemeSdk {
  readonly themes: Readonly<ShallowRef<readonly UiThemeContribution[]>>
  registerTheme(contribution: UiThemeContribution): () => void
  resolveActive(preference: string, date?: Date): UiThemeContribution | undefined
}

export const themeSdkKey = defineKey<ThemeSdk>("deskfleet:ui:sdk:themes")
