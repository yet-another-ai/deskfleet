export const INTERFACE_TEXT_SCALE_PROPERTY = "--ui-text-scale"

/** Apply a device-local CSS text scale factor on desktop without zooming window chrome. */
export function applyInterfaceTextScale(percent: number, root: HTMLElement = document.documentElement): void {
  if (!Number.isFinite(percent) || percent <= 0 || percent === 100) {
    root.style.removeProperty(INTERFACE_TEXT_SCALE_PROPERTY)
    return
  }
  root.style.setProperty(INTERFACE_TEXT_SCALE_PROPERTY, String(percent / 100))
}

/** Expose interface text scaling on macOS desktop renderers; leave other desktop platforms unchanged. */
export function desktopInterfaceTextScaleHandler(platform: string): ((percent: number) => void) | undefined {
  return platform === "darwin" ? percent => applyInterfaceTextScale(percent) : undefined
}
