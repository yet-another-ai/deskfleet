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
  disabled: () => boolean
  composerActive?: () => boolean
  onSearch: (initialQuery?: string) => void
  onQuote: (selectedText: string) => void
}

interface Entry { compute: () => SelectionMenuState; handle: (event: SelectionMenuActionEvent) => void }
interface Host { stack: Entry[]; last?: SelectionMenuState; off?: () => void }

const DISABLED: SelectionMenuState = { canSearch: false, canQuote: false, searchLabel: "", quoteLabel: "" }
const hosts = new WeakMap<SelectionMenuApi, Host>()

function syncHost(api: SelectionMenuApi, host: Host): void {
  const next = host.stack.at(-1)?.compute() ?? DISABLED
  const prev = host.last
  if (prev && prev.canSearch === next.canSearch && prev.canQuote === next.canQuote && prev.searchLabel === next.searchLabel && prev.quoteLabel === next.quoteLabel) return
  host.last = next
  void api.setState(next).catch(() => {})
}

export function useNativeSelectionMenu(options: UseNativeSelectionMenuOptions): void {
  const api = usePlatformClient().selectionMenu
  if (!api) return

  const { t, locale } = useI18n()
  let host = hosts.get(api)
  if (!host) { host = { stack: [] }; hosts.set(api, host) }
  let disposed = false

  const isBlocked = (): boolean => {
    const active = document.activeElement
    const selection = window.getSelection()
    const selectionInEditable = Boolean(selection && selection.rangeCount > 0 && (
      isEditableTextTarget(selection.anchorNode) || isEditableTextTarget(selection.focusNode)
    ))
    return options.disabled()
      || !options.pane.value?.isConnected
      || !options.content.value?.isConnected
      || selectionInEditable
      || (active instanceof Element && Boolean(active.closest("[role='dialog']")))
  }

  const compute = (): SelectionMenuState => {
    const searchLabel = t("agent.contextMenu.search")
    const quoteLabel = t("agent.contextMenu.quoteSelection")
    if (isBlocked()) return { canSearch: false, canQuote: false, searchLabel, quoteLabel }

    const canQuote = Boolean(findActiveComposer(options.pane.value))
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.rangeCount > 0) {
      const text = readSelectionInsideContent(options.content.value)
      if (!text) return { canSearch: false, canQuote: false, searchLabel, quoteLabel }
      return { canSearch: Boolean(singleLineSelectionText(text)), canQuote, searchLabel, quoteLabel }
    }
    return { canSearch: true, canQuote, searchLabel, quoteLabel }
  }

  const handle = (event: SelectionMenuActionEvent): void => {
    if (isBlocked()) return
    const selection = window.getSelection()
    const live = readSelectionInsideContent(options.content.value)
    if (selection && !selection.isCollapsed && selection.rangeCount > 0 && !live) return
    const text = live ?? (event.selectedText?.trim() ? event.selectedText : undefined)
    if (!text) return
    if (event.action === "search") options.onSearch(singleLineSelectionText(text))
    else options.onQuote(text)
  }

  const entry: Entry = { compute, handle }
  const sync = (): void => { if (!disposed && host.stack.at(-1) === entry) syncHost(api, host) }

  host.stack.push(entry)
  host.off ??= api.onAction(event => { host.stack.at(-1)?.handle(event) })

  onMounted(sync)
  watch([locale, options.disabled, () => options.composerActive?.() ?? true, options.pane, options.content], sync, { flush: "post" })
  useEventListener(document, "selectionchange", () => {
    if (readSelectionInsideContent(options.content.value)) {
      const idx = host.stack.indexOf(entry)
      if (idx !== -1 && idx !== host.stack.length - 1) { host.stack.splice(idx, 1); host.stack.push(entry) }
    }
    sync()
  })
  useEventListener(document, "focusin", sync)
  useEventListener(document, "focusout", () => { queueMicrotask(sync) })

  onScopeDispose(() => {
    disposed = true
    const idx = host.stack.indexOf(entry)
    if (idx !== -1) host.stack.splice(idx, 1)
    if (host.stack.length === 0) { host.off?.(); host.off = undefined }
    syncHost(api, host)
  })
}
