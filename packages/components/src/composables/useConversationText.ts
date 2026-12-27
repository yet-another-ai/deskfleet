import { computed, inject } from "vue"
import { conversationEntryIdKey } from "../services/preview.ts"
import { printingConversationKey } from "./useConversationViewport.ts"
import { sessionSearchKey } from "./useSessionSearch.ts"

export { textPageSize } from "../services/conversation-layout.ts"

/** Never cut a surrogate pair when revealing another slice of a log or prompt. */
export function textPrefix(text: string, limit: number): string {
  if (text.length <= limit) return text
  // Keep a log or code line intact when a newline is close to the page edge.
  const lineEnd = text.lastIndexOf("\n", limit - 1)
  if (lineEnd > Math.max(0, limit - 512)) return text.slice(0, lineEnd + 1)
  const previous = text.charCodeAt(limit - 1)
  return text.slice(0, previous >= 0xd800 && previous <= 0xdbff ? limit - 1 : limit)
}

/** Leave standalone previews intact. Session search needs the complete target in
 * the DOM for range highlighting, and printing needs every resident block. */
export function useConversationText() {
  const printing = inject(printingConversationKey, undefined)
  const search = inject(sessionSearchKey, undefined)
  const entry = inject(conversationEntryIdKey, undefined)
  const expanded = computed(() => {
    const match = search?.activeMatch.value
    return !!printing?.value || !!match && (!entry?.value || match.entryId === entry.value)
  })
  return { entry, expanded, conversation: !!printing }
}
