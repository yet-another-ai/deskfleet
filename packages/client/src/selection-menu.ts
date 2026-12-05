export type SelectionMenuAction = "search" | "quote"

export interface SelectionMenuState {
  canSearch: boolean
  canQuote: boolean
  searchLabel: string
  quoteLabel: string
}

export interface SelectionMenuActionEvent {
  action: SelectionMenuAction
  /** Selected text captured by the native host before menu dismissal, if available. */
  selectedText?: string
}

export interface SelectionMenuApi {
  setState(state: SelectionMenuState): Promise<void>
  onAction(listener: (event: SelectionMenuActionEvent) => void): () => void
}
