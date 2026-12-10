import { assertValidPluginId } from "@deskfleet/client/sdk/index"
import { invoke, provide } from "injeca"
import { getActivePinia } from "pinia"
import { computed, effectScope, h, nextTick, ref, shallowRef, toRaw, watch } from "vue"
import type { WindowItem } from "../../components/chrome/window-manager-types.ts"
import { i18n } from "../../i18n/index.ts"
import {
  defineSystemUiPlugin,
  previewSdkKey,
  type PreviewContribution,
  type PreviewSdk,
} from "../../sdk/index.ts"
import { systemWindowsKey } from "../../sdk/system/index.ts"
import { previewDefaultTitle, type PreviewDescriptor } from "../../services/preview.ts"
import {
  useLayoutStore,
  type ResourceWindowItem,
  type SessionWindowRequest,
} from "../../stores/layout.ts"

interface PreviewEntry {
  readonly id: string
  readonly request: SessionWindowRequest
}

function resourceWindowTitle(request: Extract<SessionWindowRequest, { kind: "resource" }>): string {
  if (request.item.title) return request.item.title
  const rawName = request.item.request.uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1)
  if (rawName) {
    try { return decodeURIComponent(rawName) } catch { return rawName }
  }
  return request.item.request.uri
}

function formatPreviewTitle(request: SessionWindowRequest): string {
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
      basePath: item.request.basePath,
    },
    title: item.title,
    source: item.source ? { ...item.source } : undefined,
  }
}

function previewReuseKey(request: SessionWindowRequest): string {
  return request.kind === "resource"
    ? `${request.item.request.basePath ?? ""}\0${request.item.request.uri}`
    : request.item.resourceRequest
      ? `${request.item.resourceRequest.basePath ?? ""}\0${request.item.resourceRequest.uri}`
      : `${request.item.kind}\0${request.item.content ?? ""}\0${request.item.text ?? ""}`
}

export const previewUiPlugin = defineSystemUiPlugin("preview", (container, { view }) => {
  const PreviewWindowView = view.lazy(
    () => import("./SessionPreviewWindow.vue"),
    "SessionPreviewWindow",
  )

  const contributions = shallowRef<readonly PreviewContribution[]>([])
  const sdkOpenRequest = shallowRef<SessionWindowRequest>()
  let activeHostCount = 0
  let nextSdkRequestId = 1_000_000

  function dispatchSdkRequest(
    request:
      | { kind: "preview"; item: PreviewDescriptor; reuseExisting?: boolean }
      | { kind: "resource"; item: ResourceWindowItem; reuseExisting?: boolean },
  ): boolean {
    if (activeHostCount <= 0) return false
    sdkOpenRequest.value = { id: nextSdkRequestId++, ...request } as SessionWindowRequest
    return true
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
          return dispatchSdkRequest({
            kind: "preview",
            item,
            reuseExisting: options?.reuseExisting,
          })
        },
        openResource(item, options) {
          return dispatchSdkRequest({
            kind: "resource",
            item: cloneResourceWindowItem(item),
            reuseExisting: options?.reuseExisting,
          })
        },
      }
    },
  })

  invoke(container, {
    dependsOn: { systemWindows: systemWindowsKey },
    callback({ systemWindows }, { effect, on }) {
      on("stop", () => {
        contributions.value = []
        sdkOpenRequest.value = undefined
      })

      effect(() => systemWindows.registerDynamicHost({
        id: "preview",
        mountHost(mountCtx) {
          const scope = effectScope(true)
          const layout = getActivePinia() ? useLayoutStore() : undefined
          const previews = ref<PreviewEntry[]>([])
          let countedActive = false

          const syncActiveCount = (hasContext: boolean) => {
            if (hasContext && !countedActive) {
              activeHostCount++
              countedActive = true
            } else if (!hasContext && countedActive) {
              activeHostCount = Math.max(0, activeHostCount - 1)
              countedActive = false
            }
          }

          function handleIncomingRequest(request: SessionWindowRequest | undefined): void {
            const ctx = mountCtx.hostContext.value
            if (!request || !ctx) return
            const sourceSessionId = request.item.source?.sessionId
              ?? (request.kind === "resource" ? request.item.request.sessionId : undefined)
            if (ctx.surface === "session" && sourceSessionId && sourceSessionId !== ctx.sessionId) {
              return
            }
            if (request.reuseExisting) {
              const targetKey = previewReuseKey(request)
              const existing = previews.value.find(entry => previewReuseKey(entry.request) === targetKey)
              if (existing) {
                void nextTick(() => mountCtx.focusPanel(existing.id))
                return
              }
            }
            const contentRequest = structuredClone(toRaw(request))
            const panelId = `preview:${request.id}`
            previews.value = [
              ...previews.value.filter(entry => entry.id !== panelId),
              { id: panelId, request: contentRequest },
            ]
            void nextTick(() => mountCtx.focusPanel(panelId))
          }

          const windows = scope.run(() => {
            watch(
              () => mountCtx.hostContext.value?.scopeId,
              scopeId => {
                syncActiveCount(Boolean(scopeId))
                previews.value = []
              },
              { immediate: true, flush: "sync" },
            )
            if (layout) {
              watch(() => layout.sessionWindowRequest, handleIncomingRequest)
            }
            watch(sdkOpenRequest, handleIncomingRequest)

            return computed<readonly WindowItem[]>(() =>
              mountCtx.hostContext.value
                ? previews.value.map<WindowItem>(entry => ({
                    id: entry.id,
                    slot: "plugin-window",
                    title: formatPreviewTitle(entry.request),
                    kind: "removable",
                    group: "secondary",
                    params: { request: entry.request },
                  }))
                : [],
            )
          })!

          return {
            windows,
            handleCloseWindow(panelId) {
              if (!panelId.startsWith("preview:")) return false
              previews.value = previews.value.filter(entry => entry.id !== panelId)
              return true
            },
            renderPanel({ panelId, params }) {
              if (!panelId.startsWith("preview:")) return null
              const request = (params.request as SessionWindowRequest | undefined)
                ?? previews.value.find(entry => entry.id === panelId)?.request
              if (!request) return null
              return h(PreviewWindowView, { request })
            },
            dispose() {
              syncActiveCount(false)
              scope.stop()
            },
          }
        },
      }))
    },
  })
})
