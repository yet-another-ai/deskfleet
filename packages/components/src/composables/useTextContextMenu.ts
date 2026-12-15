import type { ApplicationEditAction } from "@deskfleet/client/application"
import { computed, shallowRef } from "vue"
import { copyClipboardText } from "../components/common/ui-menu.ts"
import {
  resolveEditableTextElement,
  targetElement,
  type EditableTextElement,
} from "../services/session-selection.ts"
import { usePlatformClient } from "./usePlatformClient.ts"

export interface EditableSnapshot { element: EditableTextElement; start: number; end: number; readOnly: boolean }
export interface LinkSnapshot { element: HTMLElement; href: string; external: boolean }
export interface TextContextSnapshot {
  editable?: EditableSnapshot
  selectedText: string
  link?: LinkSnapshot
  point: { x: number; y: number }
  returnFocusTo?: HTMLElement
  canWriteClipboard: boolean
}

function resolveEditable(target: EventTarget | null): EditableSnapshot | undefined {
  const el = resolveEditableTextElement(target)
  if (!el) return undefined
  return { element: el, start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length, readOnly: el.readOnly }
}

function findLink(target: EventTarget | null): LinkSnapshot | undefined {
  const el = targetElement(target)?.closest<HTMLElement>("a[href], [data-resource-link]")
  if (!el) return undefined
  const resource = el.dataset.resourceLink
  if (resource) return { element: el, href: resource, external: false }
  if (!(el instanceof HTMLAnchorElement)) return undefined
  const rawHref = el.getAttribute("href")?.trim()
  if (!rawHref || rawHref === "#") return undefined
  return { element: el, href: el.href || rawHref, external: /^https?:/iu.test(rawHref) }
}

/** Shared DOM inspection and edit/link/devtools actions for text-surface context menus. */
export function useTextContextMenu() {
  const client = usePlatformClient()
  const snapshot = shallowRef<TextContextSnapshot>({ selectedText: "", point: { x: 0, y: 0 }, canWriteClipboard: false })
  let skipCloseFocus = false

  const isEditable = computed(() => Boolean(snapshot.value.editable && !snapshot.value.editable.readOnly))
  const hasSelection = computed(() => snapshot.value.selectedText.length > 0)
  const canInspect = computed(() => Boolean(client.application?.devtools?.inspect))

  function prepare(event: Event): TextContextSnapshot | false {
    const editable = resolveEditable(event.target)
    // On hosts without native edit commands (e.g. Web), let the browser show its native input menu.
    if (editable && !client.application?.edit) return false
    const selectedText = editable
      ? editable.element.value.slice(editable.start, editable.end)
      : (window.getSelection()?.toString() ?? "")
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
    const point = event instanceof MouseEvent ? { x: event.clientX, y: event.clientY } : { x: 0, y: 0 }
    const next: TextContextSnapshot = {
      editable,
      selectedText,
      link: editable ? undefined : findLink(event.target),
      point,
      returnFocusTo: editable?.element ?? active,
      canWriteClipboard: typeof navigator.clipboard?.writeText === "function",
    }
    snapshot.value = next
    skipCloseFocus = false
    return next
  }

  function runEdit(action: ApplicationEditAction): void {
    const { editable } = snapshot.value
    const edit = client.application?.edit
    if (!editable || !edit) return
    skipCloseFocus = true
    editable.element.focus({ preventScroll: true })
    if (action === "cut" || action === "copy" || action === "paste") {
      editable.element.setSelectionRange(editable.start, editable.end)
    }
    void edit(action).catch(() => {})
  }

  function copySelection(): void {
    if (snapshot.value.editable && client.application?.edit) runEdit("copy")
    else copyClipboardText(snapshot.value.selectedText)
  }

  function selectAll(container?: HTMLElement): void {
    if (snapshot.value.editable && client.application?.edit) {
      runEdit("selectAll")
      return
    }
    skipCloseFocus = true
    if (container) window.getSelection()?.selectAllChildren(container)
  }

  function openLink(interceptExternal?: (href: string) => boolean): void {
    const { link } = snapshot.value
    if (!link) return
    if (link.external) {
      if (interceptExternal?.(link.href)) {
        skipCloseFocus = true
        return
      }
      if (client.openExternal) void client.openExternal(link.href).catch(() => {})
      else window.open(link.href, "_blank", "noopener,noreferrer")
      return
    }
    skipCloseFocus = true
    link.element.click()
  }

  function inspectElement(): void {
    skipCloseFocus = true
    void client.application?.devtools?.inspect?.(snapshot.value.point).catch(() => {})
  }

  function closeFocus(event: Event): void {
    event.preventDefault()
    if (skipCloseFocus) { skipCloseFocus = false; return }
    const target = snapshot.value.returnFocusTo
    if (target?.isConnected && target !== document.body) target.focus({ preventScroll: true })
  }

  return {
    snapshot,
    isEditable,
    hasSelection,
    canInspect,
    prepare,
    runEdit,
    copySelection,
    selectAll,
    openLink,
    inspectElement,
    closeFocus,
    skipNextCloseFocus: () => { skipCloseFocus = true },
  }
}
