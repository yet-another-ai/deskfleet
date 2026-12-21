import { defineKey } from "injeca"

export interface DesktopThemeContribution {
  readonly id: string
  readonly isSeasonalActive?: (date?: Date) => boolean
  readonly priority?: number
  /** Full-bleed PNG path for Windows/Linux windows and the macOS About panel. */
  readonly windowIconPath?: string
  /** Optically inset PNG path for the macOS Dock. */
  readonly macDockIconPath?: string
  /** System tray PNG path for Windows/Linux. */
  readonly trayIconPath?: string
  /** Monochrome template PNG path for the macOS menu bar tray. */
  readonly trayTemplateIconPath?: string
}

export interface DesktopThemeSdk {
  registerTheme(contribution: DesktopThemeContribution): () => void
  /** Resolves a bundled desktop build asset filename to its filesystem path. */
  resolveBuildAsset(filename: string): string
}

export const desktopThemeSdkKey = defineKey<DesktopThemeSdk>("deskfleet:desktop-main:sdk:themes")
