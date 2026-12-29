import { defineInvokes, type Eventa, type EventContext, type InvokeEventa } from "@moeru/eventa"
import { createContext, type ElectronIpcRendererLike } from "@moeru/eventa/adapters/electron/renderer"
import type { RendererIpcBridge } from "../../shared/renderer-security.ts"

export function createRendererIpc(bridge: RendererIpcBridge, messageEventName: string, errorEventName: string) {
  const disposers = new Map<unknown, () => void>()
  const ipc: ElectronIpcRendererLike = {
    on(channel, listener) { const off = bridge.on(channel, (e, p) => listener(e as never, p)); disposers.set(listener, off); return off },
    removeListener(_channel, listener) { disposers.get(listener)?.(); disposers.delete(listener) },
    send(channel, ...args) { bridge.send(channel, args[0]) },
  }
  return createContext(ipc, { messageEventName, errorEventName })
}

export function onEvent<T>(ctx: EventContext<any, any>, event: Eventa<T>, listener: (payload: T) => void): () => void {
  const handler = (ev: Eventa<T>) => { listener(ev.body as T) }
  ctx.on(event, handler)
  return () => { ctx.off(event, handler) }
}

export function invokeApi<T extends Record<string, InvokeEventa<any, any>>>(
  ctx: EventContext<any, any>,
  events: T,
  mapError?: (error: unknown) => never,
): { [K in keyof T]: T[K] extends InvokeEventa<infer R, infer A> ? A extends unknown[] ? (...args: A) => Promise<R> : never : never } {
  const invokes = defineInvokes(ctx, events)
  return Object.fromEntries(Object.keys(events).map(k => [k, async (...args: unknown[]) => {
    try { return await (invokes[k] as any)(args) }
    catch (error) { if (mapError) mapError(error); throw error }
  }])) as any
}
