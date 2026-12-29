import type { CentralApi } from "@deskfleet/client/central"
import type { LocalChannelOpen } from "@deskfleet/client/local-channels"
import { RelayConnectionError } from "@deskfleet/client/relay"
import type { MessageChannelEvents } from "../../shared/ipc-events.ts"
import { DocumentScope, handleApi, senderOf, targetWebContents, type MainIpcContext } from "./ipc.ts"
import type { LocalChannelDelivery } from "./local-channels-controller.ts"

export interface WindowMessageChannels {
  open(request: LocalChannelOpen): Promise<void>
  send(id: string, data: string | Uint8Array): Promise<void>
  acknowledge(id: string, sequence: number): Promise<void>
  close(id: string): Promise<void>
  dispose(): Promise<void>
}

function identifier(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 1024 || value.includes("\0")) throw new Error("Invalid message channel identifier")
  return value
}
function openRequest(value: unknown): LocalChannelOpen {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid message channel request")
  const input = value as Record<string, unknown>
  if (input.purpose !== "agent" && input.purpose !== "terminal" && input.purpose !== "preview") throw new Error("Unsupported message channel purpose")
  return { connectionId: identifier(input.connectionId), teamId: identifier(input.teamId), machineId: identifier(input.machineId), purpose: input.purpose }
}

/** A navigation or crashed renderer retires its authority before a replacement document opens. */
export function bindMessageChannels(
  central: Pick<CentralApi, "onEvent">,
  events: MessageChannelEvents,
  create: (emit: (event: LocalChannelDelivery) => void) => WindowMessageChannels,
  ctx: MainIpcContext,
  hooks: { effect: (fn: () => () => void) => void; onStop: (fn: () => Promise<void>) => void },
): void {
  const scope = new DocumentScope<WindowMessageChannels>({
    create: contents => create(event => { if (!contents.isDestroyed()) void ctx.emit(events.delivery, event, targetWebContents(contents)) }),
    dispose: owner => owner.dispose(),
    closedError: "Message channel window has closed",
  })
  const wrapRelay = async (fn: () => Promise<void>) => {
    try { await fn() }
    catch (error) {
      if (error instanceof RelayConnectionError) throw Object.assign(new Error(error.message), { relayDeniedReason: error.relayDeniedReason })
      throw error
    }
  }
  hooks.effect(() => central.onEvent(event => { if (event.type === "accountChanged") scope.retireAll() }))
  hooks.effect(() => handleApi(ctx, events.invokes, {
    open: value => wrapRelay(() => scope.ensure(senderOf()).open(openRequest(value))),
    send: (id, data) => {
      if (typeof data !== "string" && !(data instanceof Uint8Array)) throw new Error("Invalid message channel data")
      return wrapRelay(() => scope.ensure(senderOf()).send(identifier(id), data))
    },
    ack: (id, sequence) => {
      const owner = scope.get(senderOf())
      if (!owner) return
      if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Invalid message channel acknowledgement")
      return owner.acknowledge(identifier(id), sequence)
    },
    close: id => {
      const owner = scope.get(senderOf())
      if (owner) return owner.close(identifier(id))
    },
  }))
  hooks.onStop(() => scope.close())
}
