import { shell, type BrowserWindowConstructorOptions, type WebContents } from "electron"
import {
  parseRendererWindowHash,
  type RendererWindowDescriptor,
} from "@deskfleet/client/session-window"
import { isMainRendererUrl } from "../../shared/renderer-security.ts"

/** Parses generic auxiliary window chrome metadata on the main renderer origin. */
export function parseRendererWindowUrl(url: string): RendererWindowDescriptor | undefined {
  if (!isMainRendererUrl(url)) return undefined
  try {
    return parseRendererWindowHash(new URL(url).hash)
  } catch {
    return undefined
  }
}

/** Whether `url` targets a same-origin auxiliary renderer window. */
export function isAuxiliaryRendererUrl(url: string): boolean {
  return parseRendererWindowUrl(url) !== undefined
}

/** External links use the system browser; auxiliary renderer views use peer windows. */
export function attachExternalLinks(
  contents: WebContents,
  auxiliaryWindowOptions?: (url: string) => BrowserWindowConstructorOptions | null,
): void {
  contents.setWindowOpenHandler(({ url }) => {
    try {
      if (auxiliaryWindowOptions && isAuxiliaryRendererUrl(url)) {
        const options = auxiliaryWindowOptions(url)
        return options ? { action: "allow", overrideBrowserWindowOptions: options } : { action: "deny" }
      }
      const target = new URL(url)
      if (target.protocol === "https:" || target.protocol === "http:") {
        void shell.openExternal(target.href).catch(error => console.error("External link could not be opened", error))
      }
    } catch { /* Invalid URLs cannot be opened. */ }
    return { action: "deny" }
  })
}
