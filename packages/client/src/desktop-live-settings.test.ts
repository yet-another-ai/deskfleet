import { describe, expect, test } from "vitest"
import { createDesktopLiveSettings } from "./desktop-live-settings.ts"

describe("createDesktopLiveSettings", () => {
  test("defers edits until startup and transport readiness, then sends the latest desired state", () => {
    let ready = false
    const machine = createDesktopLiveSettings({ control: true, audio: true }, () => ready)

    expect(machine.update({ control: false })).toBeNull()
    expect(machine.markStarted({ control: true, audio: true })).toBeNull()

    ready = true
    expect(machine.flush()).toEqual({ requestId: 1, control: false, audio: true })
    expect(machine.pending).toEqual({ requestId: 1, control: false, audio: true })
    expect(machine.settle({ requestId: 1, control: false, audio: true })).toEqual({ accepted: true, next: null })
    expect(machine.applied).toEqual({ control: false, audio: true })
    expect(machine.flush()).toBeNull()
  })

  test("serializes rapid edits and coalesces intermediate toggles while a request is in flight", () => {
    const machine = createDesktopLiveSettings({ control: true, audio: true }, () => true)
    expect(machine.markStarted({ control: true, audio: true })).toBeNull()

    expect(machine.update({ audio: false })).toEqual({ requestId: 1, control: true, audio: false })
    expect(machine.update({ control: false })).toBeNull()
    expect(machine.update({ audio: true })).toBeNull()

    // Ignore stale acknowledgements.
    expect(machine.settle({ requestId: 99, control: true, audio: false })).toEqual({ accepted: false, next: null })
    expect(machine.settle({ requestId: 1, control: true, audio: false })).toEqual({
      accepted: true,
      next: { requestId: 2, control: false, audio: true },
    })
    expect(machine.settle({ requestId: 2, control: false, audio: true })).toEqual({ accepted: true, next: null })
    expect(machine.applied).toEqual({ control: false, audio: true })
  })

  test("does not auto-loop after a rejected request, but allows explicit retry or newer edits", () => {
    const machine = createDesktopLiveSettings({ control: false, audio: true }, () => true)
    machine.markStarted({ control: false, audio: true })

    expect(machine.update({ control: true })).toEqual({ requestId: 1, control: true, audio: true })
    expect(machine.settle({ requestId: 1, control: false, audio: true, failed: true })).toEqual({
      accepted: true,
      next: null,
    })
    expect(machine.applied).toBeNull()

    // Explicit retry with the same settings dispatches a fresh request.
    expect(machine.update({ control: true })).toEqual({ requestId: 2, control: true, audio: true })
    // A newer edit while request 2 is in flight immediately follows up even when request 2 fails.
    expect(machine.update({ audio: false })).toBeNull()
    expect(machine.settle({ requestId: 2, control: false, audio: true, failed: true })).toEqual({
      accepted: true,
      next: { requestId: 3, control: true, audio: false },
    })
  })
})
