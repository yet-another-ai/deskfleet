const TEXT_INPUT_TYPES = new Set(["text", "search", "url", "tel", "password"])

export type EditableTextElement = HTMLTextAreaElement | HTMLInputElement

export function targetElement(target: EventTarget | null): Element | null {
  return target instanceof Element ? target : target instanceof Node ? target.parentElement : null
}

export function resolveEditableTextElement(target: EventTarget | null): EditableTextElement | undefined {
  const el = targetElement(target)?.closest<HTMLElement>("textarea, input") ?? null
  if (!(el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) || el.disabled) return undefined
  if (el instanceof HTMLInputElement && !TEXT_INPUT_TYPES.has(el.type.toLowerCase())) return undefined
  return el
}

export function isEditableTextTarget(target: EventTarget | null): boolean {
  if (resolveEditableTextElement(target)) return true
  const el = targetElement(target)
  if (!el) return false
  const editable = el.closest<HTMLElement>("[contenteditable]")
  if (!editable) return false
  const attr = editable.getAttribute("contenteditable")?.toLowerCase()
  return editable.isContentEditable || attr === "" || attr === "true" || attr === "plaintext-only"
}

export function findActiveComposer(pane: HTMLElement | null | undefined): HTMLTextAreaElement | undefined {
  const textarea = pane?.querySelector<HTMLTextAreaElement>("textarea[data-composer-input]")
  return textarea && !textarea.disabled && !textarea.readOnly ? textarea : undefined
}

export function singleLineSelectionText(text: string): string | undefined {
  const trimmed = text.trim()
  return trimmed && !/[\r\n]/u.test(trimmed) ? trimmed : undefined
}

export function quoteTextIntoComposer(composer: HTMLTextAreaElement | undefined, selectedText: string): boolean {
  const raw = selectedText.trim()
  if (!composer || !raw || composer.disabled || composer.readOnly) return false
  const quoted = `${raw.split(/\r?\n/u).map(line => `> ${line}`).join("\n")}\n\n`
  const prefix = !composer.value ? "" : composer.value.endsWith("\n\n") ? "" : composer.value.endsWith("\n") ? "\n" : "\n\n"
  const insertion = prefix + quoted
  const end = composer.value.length
  composer.focus({ preventScroll: true })
  composer.setSelectionRange(end, end)
  if (!document.execCommand?.("insertText", false, insertion)) {
    composer.setRangeText(insertion, end, end, "end")
    composer.dispatchEvent(new Event("input", { bubbles: true }))
  }
  return true
}

export function readSelectionInsideContent(content: HTMLElement | null | undefined): string | undefined {
  if (!content?.isConnected) return undefined
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return undefined
  const range = selection.getRangeAt(0)
  if (!content.contains(range.startContainer) || !content.contains(range.endContainer)) return undefined
  if (isEditableTextTarget(range.startContainer) || isEditableTextTarget(range.endContainer)) return undefined
  const text = selection.toString()
  return text.trim() ? text : undefined
}
