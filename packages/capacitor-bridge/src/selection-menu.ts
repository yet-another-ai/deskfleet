import type { PluginListenerHandle } from "@capacitor/core"
import type {
  SelectionMenuAction,
  SelectionMenuActionEvent,
  SelectionMenuApi,
  SelectionMenuState,
} from "@deskfleet/client/selection-menu"

export interface SelectionMenuBridgePayload {
  action?: string
  selectedText?: string
}

export interface SelectionMenuBridgePlugin {
  setSelectionMenu(options: SelectionMenuState): Promise<void>
  addListener(
    eventName: "selectionMenuAction",
    listenerFunc: (data: SelectionMenuBridgePayload) => void,
  ): Promise<PluginListenerHandle>
}

export function parseSelectionMenuAction(payload: SelectionMenuBridgePayload | null | undefined): SelectionMenuActionEvent | undefined {
  const action = payload?.action
  if (action !== "search" && action !== "quote") return undefined
  const selectedText = typeof payload?.selectedText === "string" ? payload.selectedText : undefined
  return selectedText !== undefined ? { action: action as SelectionMenuAction, selectedText } : { action: action as SelectionMenuAction }
}

export function createCapacitorSelectionMenuApi(plugin: SelectionMenuBridgePlugin): SelectionMenuApi {
  return {
    async setState(state: SelectionMenuState): Promise<void> {
      await plugin.setSelectionMenu({
        canSearch: Boolean(state.canSearch),
        canQuote: Boolean(state.canQuote),
        searchLabel: state.searchLabel,
        quoteLabel: state.quoteLabel,
      })
    },
    onAction(listener: (event: SelectionMenuActionEvent) => void): () => void {
      let subscribed = true
      const handle = plugin.addListener("selectionMenuAction", payload => {
        if (!subscribed) return
        const event = parseSelectionMenuAction(payload)
        if (event) listener(event)
      })
      return () => {
        subscribed = false
        void handle.then(item => item.remove()).catch(() => {})
      }
    },
  }
}
