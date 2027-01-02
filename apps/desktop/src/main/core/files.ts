import { BrowserWindow, dialog, session, shell, webContents } from "electron"
import { toStreamHandler } from "@moeru/eventa"
import type { FileAttachmentUploadRequest, FileConflict, FileLocation, FileResourceRequest, FileTarget, FileTransfer } from "@deskfleet/client/files"
import { optional, provide, type Container } from "injeca"
import { filesChangedEvent, filesEvents, filesReadResourceEvent, filesUploadAttachmentEvent } from "../../shared/ipc-events.ts"
import { centralApiSdkKey } from "../sdk/account.ts"
import { DaemonClient } from "./daemon-client.ts"
import { WindowFiles } from "./files-controller.ts"
import { isLocalFileTarget } from "./files-local.ts"
import { configureFileMediaProtocol } from "./files-media.ts"
import { createNativeFileEndpoint } from "./files-peer.ts"
import { DocumentScope, handleApi, handleStreamInvoke, senderOf, targetWebContents } from "./ipc.ts"
import { attachTransferMiniRendererCoreKey, desktopPreferencesCoreKey, mainIpcCoreKey, transferMiniIpcCoreKey } from "./keys.ts"
import { createTransferMiniController, type TransferMiniController } from "./transfer-mini-window.ts"

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid file operation")
  return value as Record<string, unknown>
}
function text(value: unknown): string {
  if (typeof value !== "string" || !value || value.length > 32768 || value.includes("\0")) throw new Error("Invalid file path or identifier")
  return value
}
function target(value: unknown): FileTarget {
  const input = object(value)
  if (input.kind === "local") return { kind: "local", ...(input.grantId === undefined ? {} : { grantId: text(input.grantId) }) }
  if (input.kind === "machine") return { kind: "machine", machineId: text(input.machineId), teamId: text(input.teamId) }
  throw new Error("Invalid file target")
}
const location = (value: unknown): FileLocation => { const input = object(value); return { target: target(input.target), path: text(input.path) } }
function conflict(value: unknown): FileConflict | undefined {
  if (value === undefined) return undefined
  if (["ask", "replace", "rename", "skip"].includes(String(value))) return value as FileConflict
  throw new Error("Invalid conflict action")
}
function resource(value: unknown): FileResourceRequest {
  const input = object(value)
  return {
    target: target(input.target), sessionId: text(input.sessionId), uri: text(input.uri),
    ...(input.basePath !== undefined ? { basePath: text(input.basePath) } : {}),
  }
}
function attachmentUpload(value: unknown): FileAttachmentUploadRequest {
  const input = object(value)
  const hasData = input.data instanceof Uint8Array
  const hasSource = input.source !== undefined
  if (hasData === hasSource) throw new Error("Invalid attachment data")
  const sessionId = input.sessionId === undefined ? undefined : text(input.sessionId)
  const draftId = input.draftId === undefined ? undefined : text(input.draftId)
  if (Boolean(sessionId) === Boolean(draftId)) throw new Error("Choose either a Session or draft attachment target")
  const base = { target: target(input.target), ...(sessionId ? { sessionId } : { draftId }), name: text(input.name) }
  return hasData ? { ...base, data: input.data as Uint8Array } : { ...base, source: location(input.source) }
}

/** Session IDs are local to a Team registration; bare local targets have no such authority. */
export async function localSessionDirectory(_sessionId: string): Promise<string> {
  throw new Error("Session resources require an authorized Team and Machine target")
}
export const localSessionAttachmentDirectory = localSessionDirectory
export const localDraftAttachmentDirectory = localSessionDirectory

/** Main owns queues; each renderer document receives its own revocable authority. */
export function provideFiles(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:files", {
    dependsOn: {
      central: centralApiSdkKey, ctx: mainIpcCoreKey,
      transferMiniIpc: transferMiniIpcCoreKey, attachTransferMiniRenderer: attachTransferMiniRendererCoreKey,
      preferences: optional(desktopPreferencesCoreKey),
    },
    build({ dependsOn: { central, ctx, transferMiniIpc, attachTransferMiniRenderer, preferences }, on, effect }) {
      let mini: TransferMiniController | undefined
      const scope = new DocumentScope<{ manager: WindowFiles; uploads: Set<AbortController>; mediaKey: string }>({
        create: contents => {
          const window = BrowserWindow.fromWebContents(contents)
          if (!window) throw new Error("File operation requires a window")
          const uploads = new Set<AbortController>()
          const manager = new WindowFiles({
            remoteEndpoint: async t => createNativeFileEndpoint(central, t),
            isLocalTarget: t => isLocalFileTarget(central, async () => {
              const daemon = await DaemonClient.connect(() => {}, () => {})
              try { return await daemon.call("centralStatus", {}) }
              finally { daemon.close() }
            }, t),
            openPath: async path => { const err = await shell.openPath(path); if (err) throw new Error(err) },
            revealPath: async path => shell.showItemInFolder(path),
            sessionDirectory: localSessionDirectory,
            sessionAttachmentDirectory: localSessionAttachmentDirectory,
            draftAttachmentDirectory: localDraftAttachmentDirectory,
            chooseDirectory: async () => {
              const res = await dialog.showOpenDialog(window, { title: "Choose a local folder", properties: ["openDirectory", "createDirectory"] })
              return res.canceled ? null : res.filePaths[0] ?? null
            },
            confirmOverwrite: async path => (await dialog.showMessageBox(window, {
              type: "warning", title: "Replace local files", message: "Replace this item and all of its contents?",
              detail: path, buttons: ["Cancel", "Replace"], defaultId: 0, cancelId: 0, noLink: true,
            })).response === 1,
          })
          const owner = { manager, uploads, mediaKey: crypto.randomUUID() }
          manager.onChanged((transfers: FileTransfer[]) => {
            if (!scope.isCurrent(contents, owner)) return
            void ctx.emit(filesChangedEvent, transfers, targetWebContents(contents))
            mini?.publish(contents, transfers)
          })
          return owner
        },
        dispose: (owner, contents) => {
          mini?.closeForHost(contents)
          for (const controller of owner.uploads) controller.abort()
          owner.uploads.clear()
          if (!contents.isDestroyed()) void ctx.emit(filesChangedEvent, [], targetWebContents(contents))
          return owner.manager.close().catch(error => console.error("File transfer cleanup failed", error))
        },
        closedError: "File window has closed",
      })
      mini = createTransferMiniController({
        ...(preferences ? { preferences: preferences.value } : {}),
        queueFor: host => {
          const owner = scope.get(host)
          if (!owner) throw new Error("File transfers are unavailable")
          return owner.manager
        },
        transferMiniIpc,
        attachTransferMiniRenderer,
      })
      const mgr = () => scope.ensure(senderOf()).manager
      effect(() => configureFileMediaProtocol(session.defaultSession, id => webContents.fromId(id), contents => scope.get(contents)))
      effect(() => central.onEvent(event => { if (event.type === "accountChanged") scope.retireAll() }))
      effect(() => handleApi(ctx, filesEvents, {
        list: (t, p) => mgr().list(target(t), p === undefined ? undefined : text(p)),
        chooseLocalDirectory: () => mgr().chooseLocalDirectory(),
        enqueue: req => {
          const r = object(req)
          if (r.kind !== undefined && r.kind !== "file" && r.kind !== "directory") throw new Error("Invalid file kind")
          return mgr().enqueue({ source: location(r.source), destination: location(r.destination), conflict: conflict(r.conflict), ...(r.kind ? { kind: r.kind } : {}) })
        },
        openTransferMiniWindow: async () => {
          const host = senderOf()
          scope.ensure(host)
          await mini!.open(host)
        },
        transfers: () => mgr().transfers(),
        cancel: id => mgr().cancel(text(id)),
        retry: (id, c) => mgr().retry(text(id), conflict(c)),
        resolveResource: req => mgr().resolveResource(resource(req)),
        openMedia: req => mgr().openMedia(resource(req)),
        releaseMedia: async id => {
          const mediaId = text(id)
          await scope.get(senderOf())?.manager.releaseMedia(mediaId)
        },
        saveResource: req => mgr().saveResource(resource(req)),
        openResource: req => {
          const manager = mgr()
          if (!manager.openResource) throw new Error("Opening local files is unavailable")
          return manager.openResource(resource(req))
        },
        revealResource: req => {
          const manager = mgr()
          if (!manager.revealResource) throw new Error("Revealing local files is unavailable")
          return manager.revealResource(resource(req))
        },
      }))
      effect(() => handleStreamInvoke(ctx, filesReadResourceEvent, toStreamHandler(async ({ payload, options, emit }) => {
        const contents = senderOf(options), owner = scope.ensure(contents)
        const value = await owner.manager.readResource(resource(payload), {
          onProgress: progress => { if (scope.isCurrent(contents, owner)) emit({ kind: "progress", progress }) },
        })
        emit({ kind: "result", value })
      })))
      effect(() => handleStreamInvoke(ctx, filesUploadAttachmentEvent, toStreamHandler(async ({ payload, options, emit }) => {
        const contents = senderOf(options), owner = scope.ensure(contents)
        if (!owner.manager.uploadAttachment) throw new Error("Attachment upload is unavailable")
        const controller = new AbortController()
        owner.uploads.add(controller)
        const onStreamAbort = () => controller.abort()
        options?.abortController?.signal.addEventListener("abort", onStreamAbort, { once: true })
        if (options?.abortController?.signal.aborted) controller.abort()
        try {
          const value = await owner.manager.uploadAttachment(attachmentUpload(payload), {
            onProgress: progress => { if (scope.isCurrent(contents, owner)) emit({ kind: "progress", progress }) },
            signal: controller.signal,
          })
          emit({ kind: "result", value })
        } finally {
          options?.abortController?.signal.removeEventListener("abort", onStreamAbort)
          owner.uploads.delete(controller)
        }
      })))
      on("stop", () => {
        mini?.closeAll()
        return scope.close()
      })
    },
  })
}
