import type { PluginListenerHandle } from "@capacitor/core"
import type { SelectionMenuActionEvent, SelectionMenuApi, SelectionMenuState } from "@deskfleet/client/selection-menu"

export interface SelectionMenuBridgePayload { action?: string; selectedText?: string }

export interface SelectionMenuBridgePlugin {
  setSelectionMenu(options: SelectionMenuState): Promise<void>
  addListener(eventName: "selectionMenuAction", listenerFunc: (data: SelectionMenuBridgePayload) => void): Promise<PluginListenerHandle>
}

export function createCapacitorSelectionMenuApi(plugin: SelectionMenuBridgePlugin): SelectionMenuApi {
  return {
    async setState(state) {
      await plugin.setSelectionMenu({
        canSearch: Boolean(state.canSearch),
        canQuote: Boolean(state.canQuote),
        searchLabel: state.searchLabel,
        quoteLabel: state.quoteLabel,
      })
    },
    onAction(listener) {
      let active = true
      const handle = plugin.addListener("selectionMenuAction", payload => {
        if (!active || (payload?.action !== "search" && payload?.action !== "quote")) return
        const event: SelectionMenuActionEvent = typeof payload.selectedText === "string"
          ? { action: payload.action, selectedText: payload.selectedText }
          : { action: payload.action }
        listener(event)
      })
      return () => { active = false; void handle.then(item => item.remove()).catch(() => {}) }
    },
  }
}
