import type { PluginListenerHandle } from "@capacitor/core"
import type { TerminalKeyboardApi, TerminalKeyboardInputEvent } from "@deskfleet/client/terminal-keyboard"

export interface TerminalKeyboardBridgePayload {
  kind?: string
  text?: string
  key?: string
  ctrl?: boolean
  alt?: boolean
  shift?: boolean
  meta?: boolean
}

export interface TerminalKeyboardBridgePlugin {
  setTerminalKeyboard(options: { active: boolean }): Promise<void>
  addListener(
    eventName: "terminalKeyboardEvent",
    listenerFunc: (data: TerminalKeyboardBridgePayload) => void,
  ): Promise<PluginListenerHandle>
}

export function normalizeTerminalKeyboardPayload(
  payload: TerminalKeyboardBridgePayload | null | undefined,
): TerminalKeyboardInputEvent | null {
  if (!payload || typeof payload.kind !== "string") return null
  if (payload.kind === "text" || payload.kind === "paste") {
    return typeof payload.text === "string" && payload.text.length > 0
      ? { kind: payload.kind, text: payload.text }
      : null
  }
  if (payload.kind === "key") {
    if (typeof payload.key !== "string" || payload.key.length === 0) return null
    const event: Extract<TerminalKeyboardInputEvent, { kind: "key" }> = { kind: "key", key: payload.key }
    if (payload.ctrl) event.ctrl = true
    if (payload.alt) event.alt = true
    if (payload.shift) event.shift = true
    if (payload.meta) event.meta = true
    return event
  }
  if (payload.kind === "blur") return { kind: "blur" }
  return null
}

export function createCapacitorTerminalKeyboardApi(
  plugin: TerminalKeyboardBridgePlugin,
  options: { ownsFocus: boolean },
): TerminalKeyboardApi {
  return {
    ownsFocus: options.ownsFocus,
    async setActive(active) {
      await plugin.setTerminalKeyboard({ active: Boolean(active) })
    },
    ...(options.ownsFocus
      ? {
          onInput(listener) {
            let active = true
            const handle = plugin.addListener("terminalKeyboardEvent", payload => {
              if (!active) return
              const event = normalizeTerminalKeyboardPayload(payload)
              if (event) listener(event)
            })
            return () => {
              active = false
              void handle.then(item => item.remove()).catch(() => {})
            }
          },
        }
      : {}),
  }
}
