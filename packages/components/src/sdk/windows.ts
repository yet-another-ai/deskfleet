import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { defineKey } from "injeca"
import type { Component, ShallowRef } from "vue"

export type WindowSurfaceKind = "session" | "workspace-agent" | "machine"

export interface WindowMachineTarget {
  readonly id: string
  readonly name: string
  readonly local: boolean
  readonly online: boolean
  readonly currentTarget: boolean
  readonly teamId?: string
}

export interface WindowHostContext {
  readonly surface: WindowSurfaceKind
  readonly scopeId: string
  readonly platform: DeskfleetDesktopApi["platform"]
  readonly mobile: boolean
  readonly machine?: WindowMachineTarget
  readonly workspaceId?: string
  readonly worktreeId?: string
  readonly sessionId?: string
}

export type WindowTextGetter = string | ((context: WindowHostContext) => string)

export interface WindowInstanceState<P extends Record<string, unknown> = Record<string, unknown>> {
  readonly title?: string
  readonly params: P
}

export interface WindowInstanceEntry<P extends Record<string, unknown> = Record<string, unknown>>
  extends WindowInstanceState<P> {
  readonly id: string
}

export interface CustomWindowPanelProps {
  readonly context: WindowHostContext
  readonly title: string
  readonly params: Readonly<Record<string, unknown>>
  readonly navigationId?: number
  readonly active: boolean
  readonly onUpdateParams: (nextParams: Record<string, unknown>) => void
  readonly onUpdateTitle: (nextTitle: string) => void
}

export interface WindowConversationLinkHandler {
  canHandle(href: string): boolean
  onIntercept(context: {
    readonly href: string
    readonly scopeKey: string
    readonly sessionId?: string
  }): boolean
  readonly overlayComponent?: Component
}

export interface CustomWindowContribution {
  /** Unique kebab-case window type identifier (e.g. `"web-preview"`). */
  readonly id: string
  /** Fallback window title provided by the plugin when an instance has no explicit `title`. */
  readonly defaultTitle: WindowTextGetter
  readonly tooltip?: WindowTextGetter
  readonly icon?: Component
  readonly group?: "main" | "secondary"
  readonly initialWidth?: number
  readonly lazy?: boolean
  readonly renderer?: "always" | "onlyWhenVisible"
  readonly unopenedKind?: string
  /** Wrap the panel body in a bidirectional `UiScrollArea`. */
  readonly scroll?: boolean
  /** Skip restoring instances from durable layout storage across reloads; explicit popouts still hydrate via `restoreState`. */
  readonly transient?: boolean
  /** Predicate deciding whether this window type is available in a given `<WindowManager>` host. */
  readonly when?: (context: WindowHostContext) => boolean
  readonly createAction?: {
    readonly label: WindowTextGetter
    readonly icon: Component
    readonly mobileAttr?: string
    readonly placement?: "before-terminal" | "after-terminal"
    readonly initialState?: (context: WindowHostContext) => WindowInstanceState
  }
  /** Optional mobile persistence key per `<WindowManager>` host context. */
  readonly mobileStorageKey?: (context: WindowHostContext) => string | undefined
  /** Restores persisted instance state (`params` and optional plugin-provided `title`); returning `null` drops invalid entries. */
  readonly restoreState?: (
    raw: Readonly<Record<string, unknown>>,
    context: WindowHostContext,
  ) => WindowInstanceState | null
  /** Validates/normalizes programmatic `openWindow` state; returning `null` rejects invalid open requests. */
  readonly resolveOpenState?: (request: {
    readonly title?: string
    readonly params: Readonly<Record<string, unknown>>
  }) => WindowInstanceState | null
  /** Optional matcher to reuse an existing open instance of this window type. */
  readonly findReusableInstance?: <T extends WindowInstanceEntry>(
    entries: readonly T[],
    requested: WindowInstanceState,
  ) => T | undefined
  /** Content component rendered inside the window tab/card. Never sees `WindowManager`. */
  readonly component: Component
  /** Optional conversation link interceptor contributed to Session conversation panes. */
  readonly conversationLink?: WindowConversationLinkHandler
}

export interface OpenCustomWindowRequest {
  readonly windowId: string
  /** Optional target scope filter (e.g. `{ sessionId }` or `{ machineId }`). */
  readonly target?: {
    readonly sessionId?: string
    readonly machineId?: string
    readonly scopeId?: string
  }
  readonly title?: string
  readonly params: Record<string, unknown>
}

export interface DispatchedCustomWindowRequest extends OpenCustomWindowRequest {
  readonly id: number
}

export interface WindowsSdk {
  registerWindow(window: CustomWindowContribution): () => void
  openWindow(request: OpenCustomWindowRequest): boolean
  isAvailable(windowId?: string, target?: OpenCustomWindowRequest["target"]): boolean
  readonly lastOpenRequest: ShallowRef<DispatchedCustomWindowRequest | undefined>
}

/**
 * Public UI SDK capability for registering removable custom windows across all `<WindowManager>`
 * surfaces (Session, Workspace Agent, and Remote Control).
 */
export const windowsSdkKey = defineKey<WindowsSdk>("deskfleet:ui:sdk:windows", {
  exclusive: true,
})
