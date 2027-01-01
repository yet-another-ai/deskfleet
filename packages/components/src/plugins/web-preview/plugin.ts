import { Globe } from "@lucide/vue"
import { invoke, optional } from "injeca"
import { defineComponent, h, markRaw, onScopeDispose, shallowRef, watch } from "vue"
import { i18n } from "../../i18n/index.ts"
import {
  defineUiPlugin,
  portsApiKey,
  windowsSdkKey,
  type CustomWindowPanelProps,
  type PluginDefinition,
} from "../../sdk/index.ts"
import {
  findReusableWebPreview,
  formatWebPreviewTabTitle,
  normalizeWebPreviewUrl,
  parseLoopbackUrl,
  parseWebPreviewInput,
  type WebPreviewTarget,
} from "./web-preview.ts"

const fallbackTitle = () => i18n.global.t("webPreview.title")
const titleForUrl = (url: string | null): string | undefined =>
  url ? formatWebPreviewTabTitle(url, fallbackTitle()) : undefined

/**
 * User-level UI window plugin (`builtin: false`) that registers `web-preview` as a
 * removable `CustomWindowContribution` on `windowsSdkKey`.
 *
 * Uses `optional(portsApiKey)` so Session and Remote Control Web Preview panels activate
 * whenever `portsApiKey` is provided (Desktop and Capacitor Mobile), while pure Web browsers
 * keep Web Preview panels hidden and still intercept `http://` loopback links in Session
 * conversations with `SessionLoopbackLinkDialog`.
 */
export const webPreviewUiPlugin: PluginDefinition = defineUiPlugin("web-preview", (container, { view }) => {
  let dialogSeq = 0
  const activeLoopbackDialog = shallowRef<{
    readonly id: number
    readonly scopeKey: string
    readonly sessionId?: string
    readonly target: WebPreviewTarget
  }>()

  const LazyWebPreviewPanel = view.lazy(() => import("./SessionWebPreviewPanel.vue"), "SessionWebPreviewPanel")
  const LazyLoopbackDialog = view.lazy(() => import("./SessionLoopbackLinkDialog.vue"), "SessionLoopbackLinkDialog")

  const WebPreviewPanelView = view(defineComponent(
    (props: CustomWindowPanelProps) => () =>
      props.context.sessionId || props.context.machine
        ? h(LazyWebPreviewPanel, {
            sessionId: props.context.sessionId,
            machineId: props.context.machine?.id,
            hostMachine: props.context.machine,
            initialUrl: typeof props.params.url === "string" ? props.params.url : null,
            navigationId: props.navigationId,
            class: "h-full",
            onChange: (url: string) => {
              props.onUpdateParams({ url })
              props.onUpdateTitle(formatWebPreviewTabTitle(url, fallbackTitle()))
            },
          })
        : null,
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

  const LoopbackOverlayView = view(defineComponent((props: { scopeKey: string; sessionId?: string }) => {
    let currentScope = props.scopeKey
    watch(
      () => props.scopeKey,
      nextScopeKey => {
        currentScope = nextScopeKey
        if (activeLoopbackDialog.value && activeLoopbackDialog.value.scopeKey !== nextScopeKey) {
          activeLoopbackDialog.value = undefined
        }
      },
      { immediate: true },
    )
    onScopeDispose(() => {
      if (activeLoopbackDialog.value?.scopeKey === currentScope) {
        activeLoopbackDialog.value = undefined
      }
    })
    return () => {
      const current = activeLoopbackDialog.value
      if (!current || current.scopeKey !== props.scopeKey) return null
      return h(LazyLoopbackDialog, {
        key: current.id,
        sessionId: current.sessionId,
        target: current.target,
        onClose: () => {
          if (activeLoopbackDialog.value?.id === current.id) activeLoopbackDialog.value = undefined
        },
      })
    }
  }, { props: ["scopeKey", "sessionId"] }))

  invoke(container, {
    dependsOn: { windows: windowsSdkKey, ports: optional(portsApiKey) },
    callback({ windows, ports }, { effect, on }) {
      const hasPorts = shallowRef(Boolean(ports?.value))
      on("dependency-change", ({ dependsOn: next, decide }) => {
        hasPorts.value = Boolean(next.ports?.value)
        return decide.handled()
      })
      on("stop", () => { activeLoopbackDialog.value = undefined })

      effect(() => windows.registerWindow({
        id: "web-preview",
        defaultTitle: fallbackTitle,
        icon: markRaw(Globe),
        group: "secondary",
        initialWidth: 380,
        renderer: "always",
        lazy: true,
        unopenedKind: "web-preview",
        when: ctx =>
          hasPorts.value
          && (ctx.surface === "session" || ctx.surface === "machine")
          && Boolean(ctx.machine),
        mobileStorageKey: ctx =>
          ctx.surface === "session" && ctx.sessionId
            ? `deskfleet.mobile-web-previews:${ctx.sessionId}`
            : ctx.surface === "machine"
              ? `deskfleet.mobile-web-previews:machine:${ctx.scopeId}`
              : undefined,
        createAction: {
          label: () => i18n.global.t("webPreview.new"),
          icon: markRaw(Globe),
          mobileAttr: "data-new-web-preview",
          initialState: () => ({ params: { url: null } }),
        },
        restoreState: raw => {
          const url = normalizeWebPreviewUrl(raw.url)
          const explicitTitle = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined
          return {
            title: explicitTitle ?? titleForUrl(url),
            params: { url },
          }
        },
        resolveOpenState: ({ title, params }) => {
          if (!hasPorts.value) return null
          const normalized = normalizeWebPreviewUrl(params.url)
          if (!normalized || !parseWebPreviewInput(normalized)) return null
          const resolvedTitle =
            (typeof title === "string" && title.trim() ? title.trim() : undefined)
            ?? titleForUrl(normalized)
          return {
            title: resolvedTitle,
            params: { url: normalized },
          }
        },
        findReusableInstance: (entries, requested) => {
          const target = typeof requested.params.url === "string" ? parseWebPreviewInput(requested.params.url) : null
          return target ? findReusableWebPreview(entries, entry => entry.params.url, target) : undefined
        },
        component: WebPreviewPanelView,
        conversationLink: {
          canHandle: href => parseLoopbackUrl(href) !== null,
          onIntercept: ({ href, scopeKey, sessionId }) => {
            const target = parseLoopbackUrl(href)
            if (!target) return false
            activeLoopbackDialog.value = { id: ++dialogSeq, scopeKey, sessionId, target }
            return true
          },
          overlayComponent: LoopbackOverlayView,
        },
      }))
    },
  })
})
