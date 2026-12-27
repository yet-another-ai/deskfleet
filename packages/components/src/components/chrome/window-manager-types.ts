import type { Component } from "vue"
import type { TerminalSummary } from "@deskfleet/protocol/terminal"

export type TerminalShellSummary = Pick<TerminalSummary, "id" | "title" | "status" | "kind">

export interface WindowItem {
  id: string
  /** Slot name `#panel-${slot}`. Defaults to `id`. */
  slot?: string
  title: string
  tooltip?: string
  icon?: Component | string
  /**
   * Window lifecycle:
   * - `"permanent"` (default): always open, cannot be closed.
   * - `"companion"`: persistent side panel (hides its Dockview group when closed on desktop so layout JSON preserves open/closed state; always present in mobile pager).
   * - `"removable"`: present in `windows` while open; closing emits `close(id)`.
   */
  kind?: "permanent" | "companion" | "removable"
  /** Default placement group on desktop (`"main"` or `"secondary"`). Defaults to `"secondary"` for `"companion"`, `"main"` otherwise. */
  group?: "main" | "secondary"
  /** Initial width in px when creating a new `"secondary"` split group. */
  initialWidth?: number
  /** For `"companion"` windows on a fresh desktop layout: whether active (`true`, default) or background tab (`false`). */
  defaultActive?: boolean
  /** Defer mounting in mobile overview / swipe peeks until explicitly selected. */
  lazy?: boolean
  /** Suffix for `data-unopened-${unopenedKind}` placeholder in mobile overview (defaults to `slot ?? id`). */
  unopenedKind?: string
  /** Label for unopened placeholder in mobile overview (defaults to `title`). */
  unopenedLabel?: string
  /** Dockview panel renderer policy (`"onlyWhenVisible"` by default, `"always"` to keep mounted across tab switches). */
  renderer?: "onlyWhenVisible" | "always"
  /** A pending resource cannot yet be restored in another native window. */
  canPopout?: boolean
  /** Serializable parameters stored on the Dockview panel entry (e.g. `{ url }`). */
  params?: Record<string, unknown>
}

export interface WindowAction {
  /** Action identifier and desktop `+` menu `data-window-type`. */
  id: string
  /** Desktop `+` menu label. */
  label: string
  /** Optional mobile overview action bar label (defaults to `label`). */
  mobileLabel?: string
  /** Optional attribute placed on the mobile overview button (e.g. `"data-new-web-preview"`). */
  mobileAttr?: string
  /** Hide this action on mobile (e.g. when a singleton tab is already open). */
  mobileHidden?: boolean
  /** Placement relative to the built-in `New terminal` action (`"after-terminal"` by default). */
  placement?: "before-terminal" | "after-terminal"
  icon?: Component | string
  disabled?: boolean
  /** Opens/creates the target window and returns its `WindowItem.id` to place and focus. */
  open: () => Promise<string | undefined> | string | undefined
}

export interface WindowActiveRequest {
  /** Navigation token; each distinct token is fulfilled at most once. */
  token: string
  /** Target window ID to focus once present in `windows`. */
  panelId?: string
  /** Optional fallback window ID if `panelId` is unavailable in `windows`. */
  fallbackPanelId?: string
}

export interface WindowManagerHandle {
  focus(id: string): boolean
}
