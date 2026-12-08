import { defineEventa } from "@moeru/eventa"
import type { ElectronMainEmitOptions } from "@moeru/eventa/adapters/electron/main"
import {
  assertValidPluginEventSegment,
  pluginEventPrefix,
} from "@deskfleet/client/sdk/eventa"
import { defineKey } from "injeca"
import { defineApiEvents } from "../../shared/ipc-events.ts"
import { handleApi, type MainIpcContext } from "../ipc.ts"

export type PluginMainApiHandlers<T, K extends keyof T> = {
  [P in K]-?: NonNullable<T[P]> extends (...args: infer A) => Promise<infer R>
    ? (...args: A) => R | Promise<R>
    : never
}

export interface PluginMainEventa {
  readonly pluginId: string
  readonly prefix: string
  handleApi<T, const K extends readonly (keyof T)[]>(
    methods: K,
    handlers: PluginMainApiHandlers<T, K[number]>,
  ): () => void
  emit<Payload>(
    eventName: string,
    payload: Payload,
    options?: ElectronMainEmitOptions,
  ): Promise<void>
}

export const pluginMainEventaKey = defineKey<PluginMainEventa>(
  "deskfleet:desktop-main:sdk:eventa",
  { exclusive: true },
)

export function createScopedPluginMainEventa(
  ctx: MainIpcContext,
  pluginId: string,
): { channel: PluginMainEventa; dispose: () => void } {
  const prefix = pluginEventPrefix(pluginId)
  const disposers = new Set<() => void>()
  let disposed = false

  const channel: PluginMainEventa = {
    pluginId,
    prefix,
    handleApi<T, const K extends readonly (keyof T)[]>(
      methods: K,
      handlers: PluginMainApiHandlers<T, K[number]>,
    ): () => void {
      if (disposed) {
        throw new Error(`Plugin '${pluginId}' Eventa channel is already disposed`)
      }
      for (const method of methods) {
        assertValidPluginEventSegment(String(method))
      }
      const events = defineApiEvents<T, K>(prefix, methods)
      const unregister = handleApi(ctx, events, handlers as never)
      const off = () => {
        if (!disposers.delete(off)) return
        unregister()
      }
      disposers.add(off)
      return off
    },
    async emit<Payload>(
      eventName: string,
      payload: Payload,
      options?: ElectronMainEmitOptions,
    ): Promise<void> {
      if (disposed) return
      assertValidPluginEventSegment(eventName)
      const event = defineEventa<Payload>(`${prefix}:${eventName}`)
      await ctx.emit(event, payload, options)
    },
  }

  return {
    channel,
    dispose() {
      disposed = true
      for (const off of [...disposers]) off()
    },
  }
}
