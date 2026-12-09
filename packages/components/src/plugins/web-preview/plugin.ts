import { Globe } from "@lucide/vue"
import { invoke } from "injeca"
import { defineComponent, h, markRaw, shallowRef, watch } from "vue"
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
  parseLoopbackHttpUrl,
  parseWebPreviewInput,
  type WebPreviewTarget,
} from "./web-preview.ts"

const fallbackTitle = () => i18n.global.t("webPreview.title")
const titleForUrl = (url: string | null): string | undefined =>
  url ? formatWebPreviewTabTitle(url, fallbackTitle()) : undefined

/**
 * User-level UI window plugin (`builtin: false`) that registers `web-preview` as a
 * removable `CustomWindowContribution` on `windowsSdkKey` across both Session and
 * Remote Control `<WindowManager>` surfaces whenever `portsApiKey` is present.
 *
 * Stays quiescently `pending` with zero code executed on pure Web browsers.
 */
export const webPreviewUiPlugin: PluginDefinition = defineUiPlugin("web-preview", (container, { view }) => {
  let dialogSeq = 0
  const activeLoopbackDialog = shallowRef<{
    readonly id: number
    readonly sessionId: string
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

  const LoopbackOverlayView = view(defineComponent((props: { sessionId: string }) => {
    watch(() => props.sessionId, nextSessionId => {
      if (activeLoopbackDialog.value && activeLoopbackDialog.value.sessionId !== nextSessionId) {
        activeLoopbackDialog.value = undefined
      }
    })
    return () => {
      const current = activeLoopbackDialog.value
      if (!current || current.sessionId !== props.sessionId) return null
      return h(LazyLoopbackDialog, {
        key: current.id,
        sessionId: current.sessionId,
        target: current.target,
        onClose: () => {
          if (activeLoopbackDialog.value?.id === current.id) activeLoopbackDialog.value = undefined
        },
      })
    }
  }, { props: ["sessionId"] }))

  invoke(container, {
    dependsOn: { windows: windowsSdkKey, ports: portsApiKey },
    callback({ windows }, { effect, on }) {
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
          (ctx.surface === "session" || ctx.surface === "machine")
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
          canHandle: href => parseLoopbackHttpUrl(href) !== null,
          onIntercept: ({ href, sessionId }) => {
            const target = parseLoopbackHttpUrl(href)
            if (!target) return false
            activeLoopbackDialog.value = { id: ++dialogSeq, sessionId, target }
            return true
          },
          overlayComponent: LoopbackOverlayView,
        },
      }))
    },
  })
})
