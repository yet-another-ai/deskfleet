import type { Session, WebContents } from "electron"
import { FILE_MEDIA_ORIGIN, FILE_MEDIA_SCHEME, isMainRendererUrl } from "../../shared/renderer-security.ts"
import type { WindowFiles } from "./files-controller.ts"

const DOCUMENT_HEADER = "Sec-DeskFleet-Media-Document"

interface MediaOwner {
  mediaKey: string
  manager: Pick<WindowFiles, "mediaResponse">
}

/**
 * Electron's protocol handler does not receive a WebContents. Stamp requests
 * from the owning main frame before dispatch, and recheck the document epoch
 * when serving them. A copied URL never grants another window file access.
 */
export function configureFileMediaProtocol(
  target: Pick<Session, "protocol" | "webRequest">,
  contentsFor: (id: number) => WebContents | undefined,
  ownerFor: (contents: WebContents) => MediaOwner | undefined,
): () => void {
  const { protocol, webRequest } = target
  const filter = { urls: [`${FILE_MEDIA_SCHEME}://*/*`] }
  webRequest.onBeforeSendHeaders(filter, (details, callback) => {
    const { webContents: contents, frame, initiatorOrigin, resourceType, requestHeaders } = details
    if (!contents || contents.isDestroyed() || !frame || frame !== contents.mainFrame || !initiatorOrigin
      || resourceType !== "media" || !isMainRendererUrl(frame.url) || initiatorOrigin !== frame.origin) {
      return callback({ cancel: true })
    }
    const owner = ownerFor(contents)
    if (!owner) return callback({ cancel: true })
    callback({ requestHeaders: { ...requestHeaders, [DOCUMENT_HEADER]: `${contents.id}/${owner.mediaKey}` } })
  })
  protocol.handle(FILE_MEDIA_SCHEME, request => {
    const [rawId, key] = request.headers.get(DOCUMENT_HEADER)?.split("/") ?? []
    const contents = key && Number.isSafeInteger(Number(rawId)) ? contentsFor(Number(rawId)) : undefined
    const owner = contents && !contents.isDestroyed() && ownerFor(contents)
    // Electron adds initiatorOrigin to the standard Request at runtime.
    const origin = "initiatorOrigin" in request ? request.initiatorOrigin : undefined
    if (!owner || owner.mediaKey !== key || !origin || !isMainRendererUrl(contents.mainFrame.url)
      || origin !== contents.mainFrame.origin) return new Response(null, { status: 403 })
    const id = new URL(request.url).pathname.slice(1)
    if (!id || request.url !== `${FILE_MEDIA_ORIGIN}/${id}`) return new Response(null, { status: 404 })
    return owner.manager.mediaResponse(id, request)
  })
  return () => {
    protocol.unhandle(FILE_MEDIA_SCHEME)
    webRequest.onBeforeSendHeaders(null)
  }
}
