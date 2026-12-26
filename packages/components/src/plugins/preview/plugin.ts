import { assertValidPluginId } from "@deskfleet/client/sdk/index"
import { invoke, provide } from "injeca"
import { defineComponent, h, shallowRef, toRaw } from "vue"
import { i18n } from "../../i18n/index.ts"
import {
  defineUiPlugin,
  previewSdkKey,
  windowsSdkKey,
  type CustomWindowPanelProps,
  type OpenPreviewWindowOptions,
  type PreviewContribution,
  type PreviewSdk,
  type PreviewWindowPayload,
  type ResourceWindowItem,
  type WindowsSdk,
} from "../../sdk/index.ts"
import { previewDefaultTitle } from "../../services/preview.ts"

function resourceWindowTitle(request: Extract<PreviewWindowPayload, { kind: "resource" }>): string {
  if (request.item.title) return request.item.title
  const rawName = request.item.request.uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1)
  if (rawName) {
    try { return decodeURIComponent(rawName) } catch { return rawName }
  }
  return request.item.request.uri
}

function formatPreviewTitle(request: PreviewWindowPayload): string {
  return request.kind === "preview"
    ? request.item.title || previewDefaultTitle(request.item.kind, (key, params) => i18n.global.t(key, params ?? {}))
    : resourceWindowTitle(request)
}

function cloneResourceWindowItem(item: ResourceWindowItem): ResourceWindowItem {
  return {
    request: {
      target: { ...item.request.target },
      sessionId: item.request.sessionId,
      uri: item.request.uri,
      ...(item.request.basePath !== undefined ? { basePath: item.request.basePath } : {}),
    },
    ...(item.title ? { title: item.title } : {}),
    ...(item.source ? { source: { ...item.source } } : {}),
  }
}

function clonePayload(payload: PreviewWindowPayload): PreviewWindowPayload {
  return payload.kind === "resource"
    ? { kind: "resource", item: cloneResourceWindowItem(payload.item) }
    : { kind: "preview", item: structuredClone(toRaw(payload.item)) }
}

function parsePreviewPayload(raw: unknown): PreviewWindowPayload | null {
  if (!raw || typeof raw !== "object") return null
  const candidate = raw as { kind?: unknown; item?: unknown }
  if ((candidate.kind !== "preview" && candidate.kind !== "resource") || !candidate.item || typeof candidate.item !== "object") {
    return null
  }
  return clonePayload(candidate as PreviewWindowPayload)
}

function previewReuseKey(request: PreviewWindowPayload): string {
  return request.kind === "resource"
    ? `${request.item.request.basePath ?? ""}\0${request.item.request.uri}`
    : request.item.resourceRequest
      ? `${request.item.resourceRequest.basePath ?? ""}\0${request.item.resourceRequest.uri}`
      : `${request.item.kind}\0${request.item.content ?? ""}\0${request.item.text ?? ""}`
}

export const previewUiPlugin = defineUiPlugin("preview", (container, { view }) => {
  const LazyPreviewWindow = view.lazy(
    () => import("./SessionPreviewWindow.vue"),
    "SessionPreviewWindow",
  )

  const PreviewPanelView = view(defineComponent(
    (props: CustomWindowPanelProps) => () => {
      const request = parsePreviewPayload(props.params.request)
      return request ? h(LazyPreviewWindow, { request }) : null
    },
    {
      props: [
        "context",
        "title",
        "params",
        "navigationId",
        "active",
        "onUpdateParams",
        "onUpdateTitle",
      ],
    },
  ))

  const contributions = shallowRef<readonly PreviewContribution[]>([])
  let activeWindows: WindowsSdk | undefined

  function dispatchOpen(payload: PreviewWindowPayload, options?: OpenPreviewWindowOptions): boolean {
    if (!activeWindows) return false
    const request = clonePayload(payload)
    return activeWindows.openWindow({
      windowId: "preview",
      target: options?.target,
      title: formatPreviewTitle(request),
      params: {
        request,
        reuseExisting: options?.reuseExisting === true,
      },
    })
  }

  provide(container, previewSdkKey, {
    visibility: "parent",
    build(): PreviewSdk {
      return {
        contributions,
        registerPreview(contribution) {
          assertValidPluginId(contribution.id)
          contributions.value = [
            ...contributions.value.filter(entry => entry.id !== contribution.id),
            contribution,
          ]
          return () => {
            contributions.value = contributions.value.filter(entry => entry !== contribution)
          }
        },
        openPreview(item, options) {
          return dispatchOpen({ kind: "preview", item }, options)
        },
        openResource(item, options) {
          return dispatchOpen({ kind: "resource", item }, options)
        },
      }
    },
  })

  invoke(container, {
    dependsOn: { windows: windowsSdkKey },
    callback({ windows }, { effect, on }) {
      activeWindows = windows
      on("stop", () => {
        activeWindows = undefined
        contributions.value = []
      })

      effect(() => windows.registerWindow({
        id: "preview",
        defaultTitle: () => previewDefaultTitle(undefined, (key, params) => i18n.global.t(key, params ?? {})),
        group: "secondary",
        transient: true,
        restoreState: raw => {
          const request = parsePreviewPayload(raw.request ?? raw)
          if (!request) return null
          const explicitTitle = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined
          return {
            title: explicitTitle ?? formatPreviewTitle(request),
            params: { request },
          }
        },
        resolveOpenState: ({ title, params }) => {
          const request = parsePreviewPayload(params.request)
          if (!request) return null
          return {
            title: (typeof title === "string" && title.trim() ? title.trim() : undefined) ?? formatPreviewTitle(request),
            params: {
              request,
              reuseExisting: params.reuseExisting === true,
            },
          }
        },
        findReusableInstance: (entries, requested) => {
          if (requested.params.reuseExisting !== true) return undefined
          const targetRequest = parsePreviewPayload(requested.params.request)
          if (!targetRequest) return undefined
          const targetKey = previewReuseKey(targetRequest)
          return entries.find(entry => {
            const candidate = parsePreviewPayload(entry.params.request)
            return Boolean(candidate && previewReuseKey(candidate) === targetKey)
          })
        },
        component: PreviewPanelView,
      }))
    },
  })
})
