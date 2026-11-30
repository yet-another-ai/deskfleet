import { afterEach, expect, test, vi } from "vitest"
import { APP_BACKGROUND_EVENT, APP_FOREGROUND_EVENT } from "@deskfleet/client/app-foreground"
import { listenForNativeBackground, listenForNativeResume } from "./native-resume.ts"

afterEach(() => { vi.unstubAllGlobals() })

test("native resume wakes connection recovery without a page visibility change", async () => {
  const windowTarget = new EventTarget()
  vi.stubGlobal("window", windowTarget)
  const resumed = vi.fn()
  windowTarget.addEventListener(APP_FOREGROUND_EVENT, resumed)
  let resume = () => {}
  await listenForNativeResume(async (_event, listener) => {
    resume = listener
    return { remove: async () => {} }
  })
  resume()
  expect(resumed).toHaveBeenCalledOnce()
})

test("native pause marks the WebView backgrounded without relying on page visibility", async () => {
  const windowTarget = new EventTarget()
  vi.stubGlobal("window", windowTarget)
  const paused = vi.fn()
  windowTarget.addEventListener(APP_BACKGROUND_EVENT, paused)
  let pause = () => {}
  await listenForNativeBackground(async (_event, listener) => {
    pause = listener
    return { remove: async () => {} }
  })
  pause()
  expect(paused).toHaveBeenCalledOnce()
})
