/** Live desktop settings that can change on an active peer without renegotiation. */
export interface DesktopLiveSettings {
  control: boolean
  audio: boolean
}

export interface DesktopLiveSettingsRequest extends DesktopLiveSettings {
  requestId: number
}

export interface DesktopLiveSettingsReply extends DesktopLiveSettings {
  requestId?: number
  failed?: boolean
}

export interface DesktopLiveSettingsMachine {
  /** Desired live settings in positive polarity (`control`, `audio`). */
  readonly desired: DesktopLiveSettings
  /** Last settings confirmed by the host, or `null` before startup or after a failure. */
  readonly applied: DesktopLiveSettings | null
  /** Currently in-flight configuration request, if one is awaiting acknowledgement. */
  readonly pending: DesktopLiveSettingsRequest | null
  /** Record the initial settings applied by capture startup and return any needed follow-up. */
  markStarted(applied: DesktopLiveSettings): DesktopLiveSettingsRequest | null
  /** Update desired settings and return a request when the host should be updated now. */
  update(patch: Partial<DesktopLiveSettings>): DesktopLiveSettingsRequest | null
  /** Emit a pending settings change when transport readiness allows sending. */
  flush(): DesktopLiveSettingsRequest | null
  /**
   * Settle an in-flight request from a host acknowledgement or local timeout.
   * Stale `requestId` replies are ignored. Failed requests do not auto-retry until
   * desired settings diverge or the caller invokes `update` again.
   */
  settle(reply: DesktopLiveSettingsReply): {
    accepted: boolean
    next: DesktopLiveSettingsRequest | null
  }
}

function sameSettings(a: DesktopLiveSettings, b: DesktopLiveSettings): boolean {
  return a.control === b.control && a.audio === b.audio
}

/**
 * Serializes live `{ control, audio }` updates for both Web and native desktop viewers.
 * At most one configuration request stays in flight; rapid edits coalesce and follow up
 * once the active request settles.
 */
export function createDesktopLiveSettings(
  initial: DesktopLiveSettings,
  canSend: () => boolean,
): DesktopLiveSettingsMachine {
  let desired: DesktopLiveSettings = { control: initial.control, audio: initial.audio }
  let applied: DesktopLiveSettings | null = null
  let pending: DesktopLiveSettingsRequest | null = null
  let started = false
  let nextRequestId = 0

  function maybeSend(): DesktopLiveSettingsRequest | null {
    if (!started || pending !== null || !canSend()) return null
    if (applied !== null && sameSettings(applied, desired)) return null
    pending = { requestId: ++nextRequestId, control: desired.control, audio: desired.audio }
    return pending
  }

  return {
    get desired() { return desired },
    get applied() { return applied },
    get pending() { return pending },
    markStarted(initialApplied) {
      started = true
      applied = { control: initialApplied.control, audio: initialApplied.audio }
      return maybeSend()
    },
    update(patch) {
      desired = { ...desired, ...patch }
      return maybeSend()
    },
    flush() {
      return maybeSend()
    },
    settle(reply) {
      if (!pending) return { accepted: false, next: null }
      if (reply.requestId !== undefined && reply.requestId !== pending.requestId) {
        return { accepted: false, next: null }
      }
      const requested = pending
      pending = null
      if (reply.failed) {
        applied = null
        return {
          accepted: true,
          next: !sameSettings(requested, desired) ? maybeSend() : null,
        }
      }
      applied = { control: reply.control, audio: reply.audio }
      return {
        accepted: true,
        next: !sameSettings(applied, desired) ? maybeSend() : null,
      }
    },
  }
}
