import { DropdownMenuRadioGroup } from "reka-ui"
import type { InjectionKey } from "vue"

export interface UiMenuController { openDialog: (show?: () => void) => void; close: () => void }
export const uiMenuKey: InjectionKey<UiMenuController> = Symbol("uiMenu")

let closeActiveContextMenu: (() => void) | undefined
export function claimActiveContextMenu(close: () => void): () => void {
  if (closeActiveContextMenu && closeActiveContextMenu !== close) closeActiveContextMenu()
  closeActiveContextMenu = close
  return () => { if (closeActiveContextMenu === close) closeActiveContextMenu = undefined }
}

export function copyClipboardText(text: string | null | undefined): void {
  if (text) void navigator.clipboard?.writeText(text).catch(() => {})
}

export { DropdownMenuRadioGroup as UiMenuRadioGroup }
export { default as UiMenuCheckboxItem } from "./UiMenuCheckboxItem.vue"
export { default as UiMenuItem } from "./UiMenuItem.vue"
export { default as UiMenuLabel } from "./UiMenuLabel.vue"
export { default as UiMenuRadioItem } from "./UiMenuRadioItem.vue"
export { default as UiMenuSeparator } from "./UiMenuSeparator.vue"
export { default as UiMenuSub } from "./UiMenuSub.vue"
