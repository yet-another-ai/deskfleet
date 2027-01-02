import { hasInjectionContext, nextTick, ref } from "vue"
import type { LocationQuery, RouteLocationNormalizedLoadedGeneric } from "vue-router"
import { useOptionalMachineClient } from "../composables/usePlatformClient.ts"
import { getActivePreviewSdk, getActiveUiShell, type UiShellHandle } from "../core/container.ts"
import { router } from "../router/index.ts"
import type { ResourceWindowItem } from "../sdk/preview.ts"
import type { OpenCustomWindowRequest } from "../sdk/windows.ts"
import { scrollToConversationEntry } from "../services/conversation-locate.ts"
import {
  previewResourceRequestFromQuery,
  previewResourceRequestToQuery,
  resolvePreviewKind,
  type PreviewDescriptor,
  type PreviewSource,
} from "../services/preview.ts"
import { useLayoutStore } from "./layout.ts"

export type { ResourceWindowItem } from "../sdk/preview.ts"

export interface PreviewLocateRequest extends PreviewSource {
  id: number
  content: string
  located?: boolean
}

export const pendingPreviewLocate = ref<PreviewLocateRequest | null>(null)

let nextLocateRequestId = 1
let locatedTimer: ReturnType<typeof setTimeout> | undefined

function buildPreviewOpenTarget(
  sourceSessionId: string | undefined,
  machineId?: string,
): OpenCustomWindowRequest["target"] | false {
  const current = router.currentRoute.value
  const routeSessionId = current.name === "session" && typeof current.params?.sessionId === "string"
    ? current.params.sessionId
    : undefined
  if (routeSessionId && sourceSessionId && sourceSessionId !== routeSessionId) return false
  if (!routeSessionId && !machineId) return undefined
  return {
    ...(routeSessionId ? { sessionId: routeSessionId } : {}),
    ...(machineId ? { machineId } : {}),
  }
}

function hasFocusedPreview(query: LocationQuery): boolean {
  return query.preview !== undefined || query.previewText !== undefined
}

export async function focusPreview(item: PreviewDescriptor): Promise<void> {
  const layout = useLayoutStore()
  if (layout.compact && openPreviewFromAction(item)) return
  pendingPreviewLocate.value = null
  const current = router.currentRoute.value
  await router.push({
    path: current.path,
    hash: current.hash,
    replace: hasFocusedPreview(current.query),
    query: {
      ...current.query,
      preview: item.content || undefined,
      previewText: item.text || undefined,
      previewEntry: item.source?.entryId,
      previewItem: item.source?.itemId,
      previewKind: item.kind,
      previewTitle: item.title || undefined,
      previewMime: item.mimeType || undefined,
      ...previewResourceRequestToQuery(item.resourceRequest),
    },
  })
}

let closingPreview: Promise<void> | undefined

export function closeFocusedPreview(): Promise<void> {
  pendingPreviewLocate.value = null
  return leaveFocusedPreviewRoute()
}

async function leaveFocusedPreviewRoute(): Promise<void> {
  if (closingPreview) return closingPreview
  const { path, query, hash } = router.currentRoute.value
  if (!hasFocusedPreview(query)) return
  const conversation = {
    path, hash,
    query: {
      ...query,
      preview: undefined,
      previewText: undefined,
      previewEntry: undefined,
      previewItem: undefined,
      previewKind: undefined,
      previewTitle: undefined,
      previewMime: undefined,
      ...previewResourceRequestToQuery(),
    },
  }
  // A deep link can have a different page behind it, even in the same Session.
  if (router.options.history.state.back !== router.resolve(conversation).fullPath) {
    await router.replace(conversation)
    return
  }
  // back() is asynchronous. Share the navigation so repeated dismissals pop only once.
  closingPreview = new Promise<void>((resolve, reject) => {
    const stopAfter = router.afterEach(() => { cleanup(); resolve() })
    const stopError = router.onError(error => { cleanup(); reject(error) })
    function cleanup() { stopAfter(); stopError() }
    router.back()
  })
  try { await closingPreview }
  finally { closingPreview = undefined }
}

export function focusedPreviewFromRoute(
  route: Pick<RouteLocationNormalizedLoadedGeneric, "params" | "query">,
  shell?: UiShellHandle,
): PreviewDescriptor | undefined {
  const query = (key: string) => {
    const value = route.query[key]
    return typeof value === "string" && value ? value : undefined
  }
  const content = query("preview")
  const text = query("previewText")
  if (!content && !text) return undefined
  const explicitKind = query("previewKind")
  const mimeType = query("previewMime")
  const title = query("previewTitle")
  const entryId = query("previewEntry")
  const itemId = query("previewItem")
  const kind = resolvePreviewKind(content ?? "", explicitKind, mimeType, shell)
  const resourceRequest = previewResourceRequestFromQuery(key => route.query[key])
  const source: PreviewSource = {
    sessionId: typeof route.params.sessionId === "string" && route.params.sessionId ? route.params.sessionId : undefined,
    entryId,
    itemId,
  }
  return { kind, content, text, title, mimeType, source, resourceRequest }
}

/** Session renderers open previews as desktop tabs or mobile views via `previewSdkKey`. */
export function openPreviewFromAction(
  item: PreviewDescriptor,
  shell: UiShellHandle | undefined = getActiveUiShell(),
  machineId?: string,
): boolean {
  const target = buildPreviewOpenTarget(item.source?.sessionId, machineId)
  if (target === false) return false
  return getActivePreviewSdk(shell)?.openPreview(item, { target }) ?? false
}

/** Session resource links open in a preview tab first and resolve workspace/type inside the tab. */
export function openResourceFromAction(
  item: ResourceWindowItem,
  shell: UiShellHandle | undefined = getActiveUiShell(),
  machineId?: string,
): boolean {
  const sourceSessionId = item.source?.sessionId ?? item.request.sessionId
  const target = buildPreviewOpenTarget(sourceSessionId, machineId)
  if (target === false) return false
  return getActivePreviewSdk(shell)?.openResource(item, { target }) ?? false
}

/**
 * Capture the component's UI shell and machine target during setup so click handlers
 * target its own machine runtime even when another runtime becomes active.
 */
export function usePreviewActions() {
  const shell = hasInjectionContext() ? getActiveUiShell() : undefined
  const machineId = useOptionalMachineClient()?.target?.id
  return {
    openPreviewFromAction(item: PreviewDescriptor): boolean {
      return openPreviewFromAction(item, shell, machineId)
    },
    openResourceFromAction(item: ResourceWindowItem): boolean {
      return openResourceFromAction(item, shell, machineId)
    },
  }
}

export function performPreviewLocateDom(request: PreviewLocateRequest | null = pendingPreviewLocate.value): boolean {
  if (!request) return false
  const entryEl = request.entryId
    ? document.querySelector<HTMLElement>(`[data-conversation-entry=${JSON.stringify(request.entryId)}]`)
    : null
  if (request.entryId && !entryEl) return false
  const scope = entryEl ?? document
  const candidates = [...scope.querySelectorAll<HTMLElement>("[data-preview]")].filter(
    element => !element.dataset.previewMode || element.dataset.previewMode === "inline",
  )
  const resourceLinks = [...scope.querySelectorAll<HTMLElement>("[data-resource-link]")]
  const target = (request.itemId && candidates.find(element => element.dataset.preview === request.itemId))
    || candidates.find(element => element.dataset.previewContent === request.content)
    || (request.itemId && resourceLinks.find(element => element.dataset.resourceLink === request.itemId))
    || resourceLinks.find(element => element.dataset.resourceLink === request.content)
    || entryEl
  if (!target) return false
  if (pendingPreviewLocate.value?.id === request.id) {
    pendingPreviewLocate.value.located = true
    pendingPreviewLocate.value = null
  }
  clearTimeout(locatedTimer)
  for (const previous of document.querySelectorAll<HTMLElement>("[data-preview-located]")) delete previous.dataset.previewLocated
  target.dataset.previewLocated = "true"
  scrollToConversationEntry(target, request.sessionId)
  locatedTimer = setTimeout(() => { delete target.dataset.previewLocated }, 1600)
  return true
}

export async function locatePreviewInMainView(content: string, source?: PreviewSource): Promise<boolean> {
  const request: PreviewLocateRequest = { id: nextLocateRequestId++, content, ...source }
  pendingPreviewLocate.value = request
  const current = router.currentRoute.value
  if (source?.sessionId && (current.name !== "session" || current.params.sessionId !== source.sessionId)) {
    await router.push({ name: "session", params: { sessionId: source.sessionId }, query: {} })
  } else {
    await leaveFocusedPreviewRoute()
  }
  await nextTick()
  return request.located === true || (pendingPreviewLocate.value?.id === request.id && performPreviewLocateDom(request))
}
