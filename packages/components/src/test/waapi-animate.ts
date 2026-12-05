import { vi } from "vitest"

/** Minimal WAAPI Animation stand-in for animejs 5 composition (cancel/finish events). */
export interface FakeAnim {
  keyframes: PropertyIndexedKeyframes
  options: KeyframeAnimationOptions
  playState: AnimationPlayState
  currentTime: number | null
  playbackRate: number
  onfinish: ((event: AnimationPlaybackEvent) => void) | null
  oncancel: ((event: AnimationPlaybackEvent) => void) | null
  onremove: ((event: AnimationPlaybackEvent) => void) | null
  commitStyles: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  finish: () => void
}

function playbackEvent(type: string, currentTime: number | null): AnimationPlaybackEvent {
  return { type, currentTime } as AnimationPlaybackEvent
}

/** Create a FakeAnim and optionally push it into `created`. */
export function createFakeAnim(
  keyframes?: Keyframe[] | PropertyIndexedKeyframes | null,
  options?: number | KeyframeAnimationOptions,
  created?: FakeAnim[],
): FakeAnim {
  const anim: FakeAnim = {
    keyframes: (keyframes && !Array.isArray(keyframes) ? keyframes : {}) as PropertyIndexedKeyframes,
    options: (typeof options === "object" && options ? options : {}) as KeyframeAnimationOptions,
    playState: "running",
    currentTime: 0,
    playbackRate: 1,
    onfinish: null,
    oncancel: null,
    onremove: null,
    commitStyles: vi.fn(),
    pause: vi.fn(),
    cancel: vi.fn(),
    finish() {
      this.playState = "finished"
      this.onfinish?.(playbackEvent("finish", this.currentTime))
    },
  }
  anim.cancel.mockImplementation(() => {
    // Mirror WAAPI: a second cancel on an idle animation is a no-op.
    if (anim.playState === "idle") return
    const prior = anim.playState
    anim.playState = "idle"
    // animejs 5 finish cleanup cancel()s a finished effect; firing oncancel there
    // re-enters composition and double-counts completion. Only mid-flight (running)
    // cancels must notify oncancel for replace semantics.
    if (prior === "running") {
      anim.oncancel?.(playbackEvent("cancel", anim.currentTime))
    }
  })
  created?.push(anim)
  return anim
}

/** Spy `HTMLElement.prototype.animate` with an animejs-5-compatible mock. */
export function mockElementAnimate(created?: FakeAnim[]): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(HTMLElement.prototype, "animate").mockImplementation((keyframes, options) => {
    return createFakeAnim(keyframes, options, created) as unknown as Animation
  })
}

/** Settle a mock animation the way a finished WAAPI animation notifies listeners. */
export function finishFakeAnim(anim: Pick<FakeAnim, "finish" | "onfinish" | "playState" | "currentTime">): void {
  if ("finish" in anim && typeof anim.finish === "function") anim.finish()
  else {
    anim.playState = "finished"
    anim.onfinish?.(playbackEvent("finish", anim.currentTime ?? 0))
  }
}
