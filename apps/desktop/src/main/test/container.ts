import { createContext } from "@moeru/eventa"
import { createContainer, createNoopLogger, provide, resolve, start, stop, type Container, type ProvidedKey } from "injeca"
import { onTestFinished } from "vitest"
import type { MainIpcContext } from "../core/ipc.ts"
import { mainIpcCoreKey, windowIpcCoreKey } from "../core/keys.ts"

export function createTestMainContainer(options: {
  ctx?: MainIpcContext
  provide?: ReadonlyArray<readonly [ProvidedKey<string, any, any>, unknown]>
} = {}) {
  const ctx = options.ctx ?? (createContext() as unknown as MainIpcContext)
  const container: Container = createContainer({ logger: createNoopLogger() })
  provide(container, mainIpcCoreKey, () => ctx)
  provide(container, windowIpcCoreKey, () => ctx)
  for (const [key, value] of options.provide ?? []) provide(container, key, () => value)
  const close = () => stop(container)
  onTestFinished(close)
  return {
    container,
    ctx,
    start: () => start(container),
    stop: close,
    resolve: <D extends Record<string, ProvidedKey<string, any, any>>>(deps: D) => resolve(container, deps),
  }
}
