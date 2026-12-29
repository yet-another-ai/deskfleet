export interface AndroidBackRouter {
  back: () => void
  replace: (path: string) => Promise<unknown> | unknown
  currentRoute: { value: { path: string } }
}

export interface AndroidBackOptions {
  canGoBack: boolean
  router: AndroidBackRouter
  minimizeApp: () => void | Promise<void>
  location?: Pick<Location, "pathname">
  history?: Pick<History, "state" | "back">
  root?: ParentNode
}

function isActiveDismissableLayer(element: Element): boolean {
  if (!(element instanceof HTMLElement)) return false
  if (element.hasAttribute("inert") || element.closest("[inert]")) return false
  return true
}

/** Topmost interactive overlay, or null when only page chrome remains. */
export function topAndroidBackTarget(root: ParentNode = document): HTMLElement | null {
  const nativeDialog = root.querySelector<HTMLDialogElement>("dialog[open]")
  if (nativeDialog) return nativeDialog

  const layers = [...root.querySelectorAll('[data-dismissable-layer]:not([data-state="closed"]):not(:has([role="tooltip"]))')]
    .filter(isActiveDismissableLayer)
  const topLayer = layers.at(-1)
  if (topLayer instanceof HTMLElement) return topLayer

  const overview = root.querySelector<HTMLElement>("[data-view-overview]")
  if (overview) {
    return overview.closest<HTMLElement>("[data-mobile-windows]") ?? overview
  }

  const mobileWindows = root.querySelector<HTMLElement>("[data-mobile-windows]")
  if (mobileWindows) {
    const active = mobileWindows.getAttribute("data-mobile-active-view")
    const fallback = mobileWindows.getAttribute("data-mobile-default-view")
    if (active && fallback && active !== fallback) return mobileWindows
  }

  return null
}

function dispatchEscape(target: EventTarget): void {
  target.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape",
    code: "Escape",
    bubbles: true,
    cancelable: true,
  }))
}

/**
 * Unwind exactly one Android back target: native dialog, dismissable layer,
 * mobile overview / non-default tab, then router history.
 */
export function handleAndroidBack(options: AndroidBackOptions): void {
  const root = options.root ?? document
  const location = options.location ?? window.location
  const history = options.history ?? window.history
  const target = topAndroidBackTarget(root)
  if (target) {
    if (target instanceof HTMLDialogElement) {
      target.dispatchEvent(new Event("cancel", { cancelable: true }))
      return
    }
    dispatchEscape(target)
    return
  }

  if (history.state?.back != null) {
    options.router.back()
    return
  }
  if (!location.pathname.startsWith("/auth/") && options.router.currentRoute.value.path !== "/") {
    void options.router.replace("/")
    return
  }
  if (location.pathname.startsWith("/auth/") && options.canGoBack) {
    history.back()
    return
  }
  void options.minimizeApp()
}
