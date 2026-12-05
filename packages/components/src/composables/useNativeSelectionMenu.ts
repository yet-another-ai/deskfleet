import type { SelectionMenuActionEvent, SelectionMenuApi, SelectionMenuState } from "@deskfleet/client/selection-menu"
import { useEventListener } from "@vueuse/core"
import { onMounted, onScopeDispose, watch, type Ref } from "vue"
import { useI18n } from "vue-i18n"
import { usePlatformClient } from "./usePlatformClient.ts"
import {
  findActiveComposer,
  isEditableTextTarget,
  readSelectionInsideContent,
  singleLineSelectionText,
} from "../services/session-selection.ts"

export interface UseNativeSelectionMenuOptions {
  pane: Readonly<Ref<HTMLElement | null>>
  content: Readonly<Ref<HTMLElement | null>>
  overlay?: Readonly<Ref<HTMLElement | null>>
  disabled: () => boolean
  onSearch: (initialQuery?: string) => void
  onQuote: (selectedText: string) => void
}

interface SelectionMenuRegistration {
  computeState: () => SelectionMenuState
  handleAction: (event: SelectionMenuActionEvent) => void
}

interface SelectionMenuHost {
  stack: SelectionMenuRegistration[]
  lastSent?: SelectionMenuState
  unsubscribe?: () => void
}

const DISABLED_STATE: SelectionMenuState = {
  canSearch: false,
  canQuote: false,
  searchLabel: "",
  quoteLabel: "",
}

const hosts = new WeakMap<SelectionMenuApi, SelectionMenuHost>()

function sameState(a: SelectionMenuState | undefined, b: SelectionMenuState): boolean {
  return !!a
    && a.canSearch === b.canSearch
    && a.canQuote === b.canQuote
    && a.searchLabel === b.searchLabel
    && a.quoteLabel === b.quoteLabel
}

function getHost(api: SelectionMenuApi): SelectionMenuHost {
  let host = hosts.get(api)
  if (!host) {
    host = { stack: [] }
    hosts.set(api, host)
  }
  return host
}

function pushState(api: SelectionMenuApi, host: SelectionMenuHost, next: SelectionMenuState): void {
  if (sameState(host.lastSent, next)) return
  host.lastSent = next
  void api.setState(next).catch(() => {})
}

function syncActiveHost(api: SelectionMenuApi, host: SelectionMenuHost): void {
  const active = host.stack.at(-1)
  pushState(api, host, active ? active.computeState() : DISABLED_STATE)
}

export function useNativeSelectionMenu(options: UseNativeSelectionMenuOptions): void {
  const client = usePlatformClient()
  const api = client.selectionMenu
  if (!api) return

  const { t, locale } = useI18n()
  const host = getHost(api)
  let disposed = false
  let composerObserver: MutationObserver | undefined

  const computeState = (): SelectionMenuState => {
    const searchLabel = t("agent.contextMenu.search")
    const quoteLabel = t("agent.contextMenu.quoteSelection")
    const inactive: SelectionMenuState = { canSearch: false, canQuote: false, searchLabel, quoteLabel }

    const paneEl = options.pane.value
    const contentEl = options.content.value
    if (options.disabled() || !paneEl?.isConnected || !contentEl?.isConnected) return inactive

    const activeEl = document.activeElement
    if (isEditableTextTarget(activeEl) || (activeEl instanceof Element && activeEl.closest("[role='dialog']"))) {
      return inactive
    }

    const composerAvailable = Boolean(findActiveComposer(paneEl))
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const selectedText = readSelectionInsideContent(contentEl)
      if (!selectedText) return inactive
      return {
        canSearch: Boolean(singleLineSelectionText(selectedText)),
        canQuote: composerAvailable,
        searchLabel,
        quoteLabel,
      }
    }

    return {
      canSearch: true,
      canQuote: composerAvailable,
      searchLabel,
      quoteLabel,
    }
  }

  const handleAction = (event: SelectionMenuActionEvent): void => {
    const paneEl = options.pane.value
    const contentEl = options.content.value
    if (options.disabled() || !paneEl?.isConnected || !contentEl?.isConnected) return

    const activeEl = document.activeElement
    if (isEditableTextTarget(activeEl) || (activeEl instanceof Element && activeEl.closest("[role='dialog']"))) return

    const selection = window.getSelection()
    const hasLiveSelection = Boolean(selection && !selection.isCollapsed && selection.rangeCount > 0)
    const liveText = readSelectionInsideContent(contentEl)
    if (hasLiveSelection && !liveText) return

    const text = liveText ?? (event.selectedText?.trim() ? event.selectedText : undefined)
    if (!text) return

    if (event.action === "search") {
      options.onSearch(singleLineSelectionText(text))
    } else if (event.action === "quote") {
      options.onQuote(text)
    }
  }

  const registration: SelectionMenuRegistration = { computeState, handleAction }

  const promote = (): void => {
    const index = host.stack.indexOf(registration)
    if (index === -1 || index === host.stack.length - 1) return
    host.stack.splice(index, 1)
    host.stack.push(registration)
  }

  const sync = (): void => {
    if (disposed) return
    if (host.stack.at(-1) === registration) syncActiveHost(api, host)
  }

  host.stack.push(registration)
  if (!host.unsubscribe) {
    host.unsubscribe = api.onAction(event => {
      host.stack.at(-1)?.handleAction(event)
    })
  }

  const observeOverlay = (el: HTMLElement | null | undefined): void => {
    composerObserver?.disconnect()
    composerObserver = undefined
    if (!el || typeof MutationObserver === "undefined") return
    composerObserver = new MutationObserver(() => sync())
    composerObserver.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["disabled", "readonly"],
    })
  }

  onMounted(() => {
    observeOverlay(options.overlay?.value)
    sync()
  })

  watch(
    [locale, options.disabled, options.pane, options.content, () => options.overlay?.value ?? null],
    ([, , , , overlayEl]) => {
      observeOverlay(overlayEl)
      sync()
    },
    { flush: "post" },
  )

  useEventListener(document, "selectionchange", () => {
    if (readSelectionInsideContent(options.content.value)) promote()
    sync()
  })

  useEventListener(document, "focusin", () => sync())
  useEventListener(document, "focusout", () => {
    queueMicrotask(() => sync())
  })

  onScopeDispose(() => {
    disposed = true
    composerObserver?.disconnect()
    composerObserver = undefined
    const index = host.stack.indexOf(registration)
    if (index !== -1) host.stack.splice(index, 1)
    if (host.stack.length === 0) {
      host.unsubscribe?.()
      host.unsubscribe = undefined
    }
    syncActiveHost(api, host)
  })
}
