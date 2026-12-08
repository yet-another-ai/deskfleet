import {
  defineEventa,
  defineInvoke,
  defineInvokeEventa,
  defineInvokes,
  type Eventa,
  type EventContext,
  type InvokeEventa,
} from "@moeru/eventa"
import { defineKey } from "injeca"
import { assertValidPluginId } from "../core/owner.ts"

export type PluginApiMethods<T, K extends keyof T> = {
  [P in K]-?: NonNullable<T[P]> extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => Promise<R>
    : never
}

export interface PluginClientEventa {
  readonly pluginId: string
  readonly prefix: string
  invoke<Res, Args extends unknown[] = []>(method: string): (...args: Args) => Promise<Res>
  invokes<T, const K extends readonly (keyof T)[]>(methods: K): PluginApiMethods<T, K[number]>
  on<Payload>(eventName: string, listener: (payload: Payload) => void): () => void
}

export function pluginEventPrefix(pluginId: string): string {
  return `deskfleet:plugin:${assertValidPluginId(pluginId)}`
}

export function assertValidPluginEventSegment(segment: string): string {
  if (!segment.trim() || segment.includes("\0")) {
    throw new Error("Invalid plugin Eventa event name")
  }
  return segment
}

/**
 * Per-container client Eventa channel scoped to `deskfleet:plugin:<pluginId>:*`.
 * Available only on hosts with a client Eventa transport (Electron desktop renderer).
 */
export const pluginClientEventaKey = defineKey<PluginClientEventa>("deskfleet:client:sdk:eventa", {
  exclusive: true,
})

export function createScopedPluginClientEventa(
  ctx: EventContext<any, any>,
  pluginId: string,
): { channel: PluginClientEventa; dispose: () => void } {
  const prefix = pluginEventPrefix(pluginId)
  const unsubscribers = new Set<() => void>()
  let disposed = false

  const channel: PluginClientEventa = {
    pluginId,
    prefix,
    invoke<Res, Args extends unknown[] = []>(method: string) {
      assertValidPluginEventSegment(method)
      const call = defineInvoke(ctx, defineInvokeEventa<Res, Args>(`${prefix}:${method}`))
      return (...args: Args) => call(args)
    },
    invokes<T, const K extends readonly (keyof T)[]>(methods: K): PluginApiMethods<T, K[number]> {
      const events = Object.fromEntries(
        methods.map(method => {
          const name = assertValidPluginEventSegment(String(method))
          return [method, defineInvokeEventa(`${prefix}:${name}`)]
        }),
      ) as Record<string, InvokeEventa<any, any>>
      const bound = defineInvokes(ctx, events)
      return Object.fromEntries(
        methods.map(method => [
          method,
          (...args: unknown[]) => (bound[String(method)] as (payload: unknown[]) => Promise<unknown>)(args),
        ]),
      ) as unknown as PluginApiMethods<T, K[number]>
    },
    on<Payload>(eventName: string, listener: (payload: Payload) => void): () => void {
      if (disposed) return () => {}
      assertValidPluginEventSegment(eventName)
      const event = defineEventa<Payload>(`${prefix}:${eventName}`)
      const handler = (envelope: Eventa<Payload>) => {
        listener(envelope.body as Payload)
      }
      ctx.on(event, handler)
      const off = () => {
        if (!unsubscribers.delete(off)) return
        ctx.off(event, handler)
      }
      unsubscribers.add(off)
      return off
    },
  }

  return {
    channel,
    dispose() {
      disposed = true
      for (const off of [...unsubscribers]) off()
    },
  }
}
