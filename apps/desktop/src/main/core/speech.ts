import { BrowserWindow, type WebContents } from "electron"
import { createSpeech, speechStatus } from "@deskfleet/native"
import type { SpeechEvent } from "@deskfleet/client/speech"
import { provide, type Container } from "injeca"
import { speechEvent, speechEvents } from "../../shared/ipc-events.ts"
import { handleApi, senderOf, targetWebContents } from "./ipc.ts"
import { mainIpcCoreKey } from "./keys.ts"

const text = (value: unknown, name: string): string => {
  if (typeof value !== "string" || !value.trim() || value.length > 128) throw new Error(`Invalid speech ${name}`)
  return value
}
const locale = (value: unknown): string => Intl.getCanonicalLocales(text(value, "locale"))[0]!

/** This service belongs to the viewing device, independently of its selected Team or Machine. */
export function provideSpeech(container: Container) {
  return provide(container, "deskfleet:desktop-main:core:speech", {
    dependsOn: { ctx: mainIpcCoreKey },
    build({ dependsOn: { ctx }, on, effect }) {
      type NativeSpeech = Awaited<ReturnType<typeof createSpeech>>
      interface Active { owner: WebContents; id: string; pending: Promise<NativeSpeech>; cancelled: boolean; dispose(): void }
      let active: Active | undefined
      let closed = false

      const send = (run: Active, event: SpeechEvent) => {
        if (active === run && !run.cancelled && !run.owner.isDestroyed()) void ctx.emit(speechEvent, event, targetWebContents(run.owner))
      }
      const cancel = async (run: Active) => {
        run.cancelled = true; run.dispose()
        try { await (await run.pending).cancel() }
        finally { if (active === run) active = undefined }
      }
      async function pump(run: Active, native: NativeSpeech): Promise<void> {
        try {
          for (;;) {
            const event = await native.nextEvent()
            if (!event) { send(run, { sessionId: run.id, type: "ended" }); break }
            send(run, event as SpeechEvent)
            if (event.type === "ended") break
          }
        } catch {
          await native.cancel().catch(() => {})
          send(run, { sessionId: run.id, type: "error", code: "failed" })
          send(run, { sessionId: run.id, type: "ended" })
        } finally {
          run.dispose()
          if (active === run) active = undefined
        }
      }

      const ensureOpen = () => { if (closed) throw new Error("Speech service is closed") }
      effect(() => handleApi(ctx, speechEvents, {
        status: lang => { ensureOpen(); return speechStatus(locale(lang)) },
        start: async value => {
          ensureOpen()
          if (!value || typeof value !== "object" || !("sessionId" in value) || !("locale" in value)) throw new Error("Invalid speech request")
          const id = text(value.sessionId, "session ID"), language = locale(value.locale)
          if (active) throw new Error("Speech recognition is already active")
          const owner = senderOf(), window = BrowserWindow.fromWebContents(owner)
          const pending = createSpeech(id, language)
          const run: Active = { owner, id, pending, cancelled: false, dispose: () => {} }
          const abandon = () => { void cancel(run).catch(() => {}) }
          const navigate = (_e: unknown, _url: string, inPlace: boolean, isMainFrame: boolean) => { if (isMainFrame && !inPlace) abandon() }
          run.dispose = () => {
            owner.removeListener("destroyed", abandon); owner.removeListener("render-process-gone", abandon)
            owner.removeListener("did-start-navigation", navigate); window?.removeListener("hide", abandon)
          }
          active = run
          owner.once("destroyed", abandon); owner.once("render-process-gone", abandon); owner.on("did-start-navigation", navigate); window?.once("hide", abandon)
          try {
            const native = await pending
            if (!run.cancelled) void pump(run, native)
          } catch (error) {
            run.dispose()
            if (active === run) active = undefined
            throw error
          }
        },
        stop: async value => {
          ensureOpen()
          const id = text(value, "session ID"), run = active
          if (run && run.id === id && run.owner === senderOf()) await (await run.pending).stop()
        },
        cancel: async value => {
          ensureOpen()
          const id = text(value, "session ID"), run = active
          if (run && run.id === id && run.owner === senderOf()) await cancel(run)
        },
      }))
      on("stop", async () => { closed = true; if (active) await cancel(active) })
    },
  })
}
