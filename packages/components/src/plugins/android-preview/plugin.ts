import { Smartphone } from "@lucide/vue"
import { invoke } from "injeca"
import { defineComponent, h, markRaw } from "vue"
import { i18n } from "../../i18n/index.ts"
import {
  defineUiPlugin,
  windowsSdkKey,
  type CustomWindowPanelProps,
  type PluginDefinition,
} from "../../sdk/index.ts"

const fallbackTitle = () => i18n.global.t("androidPreview.title")

function normalizeEmulatorId(raw: unknown): string | null {
  if (typeof raw !== "string") return null
  const trimmed = raw.trim()
  return /^[A-Za-z0-9_.-]{1,256}$/u.test(trimmed) ? trimmed : null
}

/**
 * User-level UI window plugin (`builtin: false`) that registers `android-preview`
 * as a `CustomWindowContribution` on `windowsSdkKey` across Session and Machine
 * `<WindowManager>` surfaces—including pure Web browsers, Desktop, and Mobile.
 */
export const androidPreviewUiPlugin: PluginDefinition = defineUiPlugin("android-preview", (container, { view }) => {
  const LazyAndroidPreviewPanel = view.lazy(
    () => import("./SessionAndroidPreviewPanel.vue"),
    "SessionAndroidPreviewPanel",
  )

  const AndroidPreviewPanelView = view(defineComponent(
    (props: CustomWindowPanelProps) => () =>
      props.context.sessionId || props.context.machine
        ? h(LazyAndroidPreviewPanel, {
            sessionId: props.context.sessionId,
            machineId: props.context.machine?.id,
            hostMachine: props.context.machine,
            initialEmulatorId: normalizeEmulatorId(props.params.emulatorId),
            active: props.active,
            class: "h-full",
            onChange: (emulatorId: string | null, displayName?: string) => {
              props.onUpdateParams({ emulatorId })
              props.onUpdateTitle(displayName?.trim() || emulatorId || fallbackTitle())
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

  invoke(container, {
    dependsOn: { windows: windowsSdkKey },
    callback({ windows }, { effect }) {
      effect(() => windows.registerWindow({
        id: "android-preview",
        defaultTitle: fallbackTitle,
        icon: markRaw(Smartphone),
        group: "secondary",
        initialWidth: 380,
        renderer: "always",
        lazy: true,
        unopenedKind: "android-preview",
        when: ctx =>
          (ctx.surface === "session" || ctx.surface === "machine")
          && Boolean(ctx.machine),
        mobileStorageKey: ctx =>
          ctx.surface === "session" && ctx.sessionId
            ? `deskfleet.mobile-android-previews:${ctx.sessionId}`
            : ctx.surface === "machine"
              ? `deskfleet.mobile-android-previews:machine:${ctx.scopeId}`
              : undefined,
        createAction: {
          label: () => i18n.global.t("androidPreview.new"),
          icon: markRaw(Smartphone),
          mobileAttr: "data-new-android-preview",
          initialState: () => ({ params: { emulatorId: null } }),
        },
        restoreState: raw => {
          const emulatorId = normalizeEmulatorId(raw.emulatorId)
          const explicitTitle = typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : undefined
          return {
            title: explicitTitle ?? emulatorId ?? fallbackTitle(),
            params: { emulatorId },
          }
        },
        resolveOpenState: ({ title, params }) => {
          const emulatorId = normalizeEmulatorId(params.emulatorId)
          if (!emulatorId) return null
          const resolvedTitle =
            (typeof title === "string" && title.trim() ? title.trim() : undefined)
            ?? emulatorId
          return {
            title: resolvedTitle,
            params: { emulatorId },
          }
        },
        findReusableInstance: (entries, requested) => {
          const targetId = normalizeEmulatorId(requested.params.emulatorId)
          if (!targetId) return undefined
          let blank: typeof entries[number] | undefined
          for (const entry of entries) {
            const existing = normalizeEmulatorId(entry.params.emulatorId)
            if (existing === targetId) return entry
            if (!existing && !blank) blank = entry
          }
          return blank
        },
        component: AndroidPreviewPanelView,
      }))
    },
  })
})
