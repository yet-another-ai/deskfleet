import { ipcMain, type BrowserWindow, type IpcMainEvent, type WebContents } from "electron"
import { defineEventa, defineInvokeHandlers, defineStreamInvokeHandler, InvokeEventType, matchBy, type EventContext, type InvokeEventa, type toStreamHandler } from "@moeru/eventa"
import { createContext, type ElectronMainEmitOptions } from "@moeru/eventa/adapters/electron/main"
import { applicationDevtoolsChangedEvent, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL } from "../shared/ipc-events.ts"
import { isMainRendererUrl, isTransferMiniRendererUrl } from "../shared/renderer-security.ts"

export type MainIpcContext = ReturnType<typeof createContext>["context"]

const mainRenderers = new Set<WebContents>()
const windowRenderers = new Set<WebContents>()
const transferMiniRenderers = new Set<WebContents>()
const registeredInvokes = new WeakMap<EventContext<any, any>, Set<string>>()
let mainAdapter: ReturnType<typeof createContext> | undefined
let windowAdapter: ReturnType<typeof createContext> | undefined
let transferMiniAdapter: ReturnType<typeof createContext> | undefined

function invokeRegistry(ctx: EventContext<any, any>): Set<string> {
  let set = registeredInvokes.get(ctx)
  if (!set) { set = new Set(); registeredInvokes.set(ctx, set) }
  return set
}

function isRendererSender(event: Pick<IpcMainEvent, "sender" | "senderFrame">, isUrl: (url: string) => boolean): boolean {
  return event.senderFrame !== null && event.senderFrame === event.sender.mainFrame && isUrl(event.senderFrame.url)
}

export function isMainRendererSender(event: Pick<IpcMainEvent, "sender" | "senderFrame">): boolean {
  return isRendererSender(event, isMainRendererUrl)
}

export function isTransferMiniRendererSender(event: Pick<IpcMainEvent, "sender" | "senderFrame">): boolean {
  return isRendererSender(event, isTransferMiniRendererUrl)
}

export function attachMainRenderer(window: BrowserWindow): void {
  const contents = window.webContents
  mainRenderers.add(contents); windowRenderers.add(contents)
  getMainIpc(); getWindowIpc()
  const onDevtoolsOpened = () => { if (!contents.isDestroyed()) void getMainIpc().emit(applicationDevtoolsChangedEvent, true, targetWebContents(contents)) }
  const onDevtoolsClosed = () => { if (!contents.isDestroyed()) void getMainIpc().emit(applicationDevtoolsChangedEvent, false, targetWebContents(contents)) }
  contents.on("devtools-opened", onDevtoolsOpened)
  contents.on("devtools-closed", onDevtoolsClosed)
  contents.once("destroyed", () => {
    contents.removeListener("devtools-opened", onDevtoolsOpened)
    contents.removeListener("devtools-closed", onDevtoolsClosed)
    mainRenderers.delete(contents); windowRenderers.delete(contents)
  })
}

export function attachWindowRenderer(window: BrowserWindow): void {
  const contents = window.webContents
  windowRenderers.add(contents)
  getWindowIpc()
  contents.once("destroyed", () => { windowRenderers.delete(contents) })
}

export function attachTransferMiniRenderer(window: BrowserWindow): void {
  const contents = window.webContents
  transferMiniRenderers.add(contents)
  getTransferMiniIpc()
  contents.once("destroyed", () => { transferMiniRenderers.delete(contents) })
}

function adapter(
  current: ReturnType<typeof createContext> | undefined,
  channel: string,
  errorChannel: string,
  set: Set<WebContents>,
  isTrustedSender: (event: Pick<IpcMainEvent, "sender" | "senderFrame">) => boolean,
) {
  if (current) return current
  const created = createContext(ipcMain, undefined, {
    messageEventName: channel,
    errorEventName: errorChannel,
    allowSender: event => set.has(event.sender) && isTrustedSender(event),
    targets: () => set,
  })
  const registry = invokeRegistry(created.context)
  created.context.on(matchBy("*"), (event, options) => {
    if (!("invokeType" in event) || (event as { invokeType?: unknown }).invokeType !== InvokeEventType.SendEvent) return
    if (registry.has(event.id) || !event.id.endsWith("-send")) return
    const body = event.body as { invokeId?: string } | undefined
    if (!body?.invokeId) return
    const tag = event.id.slice(0, -"-send".length)
    void created.context.emit(
      { ...defineEventa(`${tag}-receive-error-${body.invokeId}`), invokeType: InvokeEventType.ReceiveEventError } as any,
      { invokeId: body.invokeId, content: { error: new Error(`No handler registered for '${tag}'`) } },
      options,
    )
  })
  return created
}

export const getMainIpc = (): MainIpcContext => (mainAdapter = adapter(mainAdapter, MAIN_IPC_CHANNEL, MAIN_IPC_ERROR_CHANNEL, mainRenderers, isMainRendererSender)).context
export const getWindowIpc = (): MainIpcContext => (windowAdapter = adapter(windowAdapter, WINDOW_IPC_CHANNEL, WINDOW_IPC_ERROR_CHANNEL, windowRenderers, isMainRendererSender)).context
export const getTransferMiniIpc = (): MainIpcContext => (transferMiniAdapter = adapter(transferMiniAdapter, TRANSFER_MINI_IPC_CHANNEL, TRANSFER_MINI_IPC_ERROR_CHANNEL, transferMiniRenderers, isTransferMiniRendererSender)).context

export function resetDesktopIpc(): void {
  mainAdapter?.dispose(); windowAdapter?.dispose(); transferMiniAdapter?.dispose()
  mainAdapter = undefined; windowAdapter = undefined; transferMiniAdapter = undefined
  mainRenderers.clear(); windowRenderers.clear(); transferMiniRenderers.clear()
}

let activeIpcOptions: ElectronMainEmitOptions | undefined

export function senderOf(options: ElectronMainEmitOptions | undefined = activeIpcOptions): WebContents {
  const sender = options?.raw?.ipcMainEvent?.sender
  if (!sender) throw new Error("Missing IPC sender")
  return sender
}

export const targetWebContents = (contents: WebContents): ElectronMainEmitOptions => ({ raw: { targetWebContents: contents } })

export function disposeAll(disposers: Record<string, () => void> | Array<() => void>): () => void {
  const list = Array.isArray(disposers) ? disposers : Object.values(disposers)
  return () => { for (const dispose of list) dispose() }
}

/** Register typed main-process handlers for a tuple-payload Eventa API contract. */
export function handleApi<T extends Record<string, InvokeEventa<any, any>>>(
  ctx: EventContext<any, any>,
  events: T,
  impl: { [K in keyof T]: T[K] extends InvokeEventa<infer R, infer A>
    ? A extends unknown[] ? (...args: A) => R | Promise<R> : never
    : never },
): () => void {
  const registry = invokeRegistry(ctx)
  const ids = Object.values(events).map(event => event.sendEvent.id)
  for (const id of ids) registry.add(id)
  const dispose = disposeAll(defineInvokeHandlers(ctx, events, Object.fromEntries(
    Object.keys(events).map(k => [k, (args: unknown[], options?: ElectronMainEmitOptions) => {
      const prev = activeIpcOptions
      activeIpcOptions = options
      try { return (impl[k] as any)(...(args ?? [])) }
      finally { activeIpcOptions = prev }
    }]),
  ) as any))
  return () => { for (const id of ids) registry.delete(id); dispose() }
}

/** Register a streaming Eventa invoke handler and record it in the context's invoke registry. */
export function handleStreamInvoke<Res, Req>(
  ctx: EventContext<any, any>,
  event: InvokeEventa<Res, Req>,
  handler: ReturnType<typeof toStreamHandler<Req, Res, ElectronMainEmitOptions>>,
): () => void {
  const registry = invokeRegistry(ctx)
  registry.add(event.sendEvent.id)
  const dispose = defineStreamInvokeHandler(ctx, event, handler)
  return () => { registry.delete(event.sendEvent.id); dispose() }
}

/** Owns per-document main-process resources keyed by WebContents and retires them on navigation, crash, or close. */
export class DocumentScope<T> {
  readonly #owners = new Map<WebContents, T>()
  readonly #watched = new Map<WebContents, () => void>()
  readonly #closing = new Set<Promise<void>>()
  readonly #create: (contents: WebContents) => T
  readonly #dispose: (owner: T, contents: WebContents) => void | Promise<void>
  readonly #closedError: string
  #closed = false

  constructor(options: { create: (contents: WebContents) => T; dispose: (owner: T, contents: WebContents) => void | Promise<void>; closedError?: string }) {
    this.#create = options.create; this.#dispose = options.dispose; this.#closedError = options.closedError ?? "Window has closed"
  }

  get(contents: WebContents): T | undefined { return this.#owners.get(contents) }
  isCurrent(contents: WebContents, owner: T): boolean { return this.#owners.get(contents) === owner && !contents.isDestroyed() }

  ensure(contents: WebContents): T {
    if (this.#closed || contents.isDestroyed()) throw new Error(this.#closedError)
    const existing = this.#owners.get(contents)
    if (existing) return existing
    const created = this.#create(contents)
    this.#owners.set(contents, created)
    if (!this.#watched.has(contents)) {
      const navigate = (_event: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => { if (isMainFrame && !inPlace) this.retire(contents) }
      const gone = () => this.retire(contents)
      const destroyed = () => { this.retire(contents); this.#watched.get(contents)?.(); this.#watched.delete(contents) }
      contents.on("did-start-navigation", navigate); contents.on("render-process-gone", gone); contents.once("destroyed", destroyed)
      this.#watched.set(contents, () => {
        contents.removeListener("did-start-navigation", navigate); contents.removeListener("render-process-gone", gone); contents.removeListener("destroyed", destroyed)
      })
    }
    return created
  }

  retire(contents: WebContents): void {
    const owner = this.#owners.get(contents)
    if (!owner) return
    this.#owners.delete(contents)
    const result = this.#dispose(owner, contents)
    if (result instanceof Promise) {
      const tracked = result.finally(() => this.#closing.delete(tracked))
      this.#closing.add(tracked)
    }
  }

  retireAll(): void { for (const contents of [...this.#owners.keys()]) this.retire(contents) }

  async close(): Promise<void> {
    this.#closed = true
    this.retireAll()
    for (const unwatch of this.#watched.values()) unwatch()
    this.#watched.clear()
    await Promise.all(this.#closing)
  }
}
