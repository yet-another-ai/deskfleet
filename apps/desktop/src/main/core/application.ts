import type { ApplicationCaptureRect, ApplicationEditAction, ApplicationExitDecision, ApplicationExitPrompt } from "@deskfleet/client/application"
import { provide, type Container } from "injeca"
import { applicationEvents } from "../../shared/ipc-events.ts"
import { desktopLifecycleSystemKey } from "../sdk/system/index.ts"
import { handleApi, senderOf } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

const EDIT_ACTIONS = new Set<ApplicationEditAction>(["undo", "redo", "cut", "copy", "paste", "selectAll"])
const MAX_CAPTURE_DIMENSION = 16384

function normalizeCaptureRect(rect: unknown): ApplicationCaptureRect | undefined {
  if (rect === undefined || rect === null) return undefined
  if (typeof rect !== "object" || Array.isArray(rect)) throw new Error("Invalid capture rectangle")
  const { x, y, width, height } = rect as Record<string, unknown>
  if (
    typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number"
    || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)
  ) {
    throw new Error("Invalid capture rectangle")
  }
  const normalized = {
    x: Math.max(0, Math.floor(x)),
    y: Math.max(0, Math.floor(y)),
    width: Math.min(MAX_CAPTURE_DIMENSION, Math.ceil(width)),
    height: Math.min(MAX_CAPTURE_DIMENSION, Math.ceil(height)),
  }
  if (normalized.width <= 0 || normalized.height <= 0) throw new Error("Invalid capture rectangle")
  return normalized
}

export interface ApplicationExitHost {
  getPrompt(): ApplicationExitPrompt | null
  respond(decision: ApplicationExitDecision): Promise<void>
}

function inspectAt(point: unknown, sender: ReturnType<typeof senderOf>): void {
  if (!point || typeof point !== "object" || Array.isArray(point)) return
  const { x, y } = point as { x?: unknown; y?: unknown }
  if (typeof x === "number" && typeof y === "number" && Number.isFinite(x) && Number.isFinite(y)) {
    sender.inspectElement(Math.max(0, Math.round(x)), Math.max(0, Math.round(y)))
  }
}

export function provideApplication(
  container: Container,
  options?: { requestRestart?: () => void | Promise<void>; exit?: ApplicationExitHost },
) {
  return provide(container, "deskfleet:desktop-main:core:application", {
    dependsOn: { lifecycle: desktopLifecycleSystemKey, ctx: mainIpcCoreKey },
    build({ dependsOn: { lifecycle, ctx }, effect }) {
      effect(() => handleApi(ctx, applicationEvents, {
        restart: () => options?.requestRestart ? options.requestRestart() : lifecycle.restart(),
        edit: action => {
          if (typeof action !== "string" || !EDIT_ACTIONS.has(action as ApplicationEditAction)) {
            throw new Error("Unknown edit operation")
          }
          senderOf()[action as ApplicationEditAction]()
        },
        capturePage: async rect => {
          const image = await senderOf().capturePage(normalizeCaptureRect(rect))
          if (image.isEmpty()) return null
          return new Uint8Array(image.toPNG())
        },
        devtoolsIsOpen: () => senderOf().isDevToolsOpened(),
        devtoolsToggle: point => {
          const sender = senderOf()
          if (sender.isDevToolsOpened()) { sender.closeDevTools(); return false }
          sender.openDevTools({ mode: "detach", activate: true })
          inspectAt(point, sender)
          return true
        },
        devtoolsInspect: point => {
          const sender = senderOf()
          if (!sender.isDevToolsOpened()) sender.openDevTools({ mode: "detach", activate: true })
          inspectAt(point, sender)
        },
        exitGetPrompt: () => options?.exit?.getPrompt() ?? null,
        exitRespond: async decision => {
          if (!decision || typeof decision !== "object" || typeof decision.confirmed !== "boolean") {
            throw new Error("Invalid exit prompt response")
          }
          await options?.exit?.respond({ confirmed: decision.confirmed, autoContinue: decision.autoContinue })
        },
      }))
    },
  })
}
