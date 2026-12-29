import { DesktopInputUnavailableError, offerDesktopInput, selectDesktopInput } from "@deskfleet/protocol/desktop-input"
import type { CentralApi } from "./central.ts"
import { createDesktopLiveSettings, type DesktopLiveSettings } from "./desktop-live-settings.ts"
import { DESKTOP_START_TIMEOUT_MS, type DesktopCapabilities, type IceCandidate, type VideoCodec } from "./desktop-media.ts"
import type { NativeDesktopRequest } from "./native-desktop.ts"
import type { CodecPreference, ViewerEvent, ViewerProcess, ViewerUiState } from "./native-desktop-session.ts"
import { createIceCandidateQueue, createPeerDisconnectGuard, PEER_SETUP_TIMEOUT_MS } from "./peer-lifecycle.ts"
import { observePeerGrant, type PeerConnectionTelemetry } from "./peer-telemetry.ts"

export interface AttemptCodecPolicy {
  codecPreference: CodecPreference
}

/** One peer lifetime; the outer session owns the window and ordered replacement. */
export function openNativeDesktopAttempt(
  central: CentralApi,
  request: NativeDesktopRequest & { audioMuted: boolean },
  viewer: ViewerProcess,
  viewerCodecs: VideoCodec[],
  excluded: Set<VideoCodec>,
  update: (state: Partial<ViewerUiState>) => void,
  failed: (error: Error & { codec?: VideoCodec; reason?: string }) => void,
  policy: AttemptCodecPolicy,
): {
  ready: Promise<void>
  readonly inputUnavailable: string | undefined
  receive(event: ViewerEvent): void
  setControl(control: boolean): void
  setAudio(audio: boolean): void
  canSelectDisplay(displayId: number, preference: CodecPreference): boolean
  cancel(): void
  release(): Promise<void>
} {
  let peerId: string | undefined
  let telemetry: PeerConnectionTelemetry | undefined
  let closed = false, offered = false, connected = false, answered = false, answerApplied = false, starting = false, started = false
  let remoteDisconnected = false
  let grantClosing: Promise<void> | undefined
  let inputReady = false
  let inputUnavailable: string | undefined
  let startupInputReady = !request.control
  let displays: DesktopCapabilities["displays"] = []
  let audioAvailable = false
  let videoReady = false
  let readyResolved = false
  let startPending = false
  let startFailure: Error | undefined
  let remoteTerminalFailure: Error | undefined
  let selectedCodec: VideoCodec | undefined
  let pendingGrant: Promise<void> | undefined
  let expires: ReturnType<typeof setTimeout> | undefined
  let inputTimeout: ReturnType<typeof setTimeout> | undefined
  const settings = createDesktopLiveSettings(
    { control: request.control, audio: !request.audioMuted },
    () => !closed && connected,
  )
  const localDisconnects = createPeerDisconnectGuard(() => transportFailed(new Error("Native desktop connection lost")))
  const remoteDisconnects = createPeerDisconnectGuard(() => transportFailed(new Error("Remote desktop connection lost")))
  const remoteCandidates: IceCandidate[] = []
  const localCandidates = createIceCandidateQueue<IceCandidate>({
    send: async candidate => {
      try { await central.candidatePeer(peerId!, candidate) }
      catch (error) {
        if (!connected) throw error
        // A working ICE path does not depend on further trickle signaling.
        // Revocation, expiry and peer failures still close the session.
        if (!closed) console.warn("Native desktop ICE candidate send failed after connection", error)
      }
    },
    onError: fail,
  })
  let resolveReady!: () => void, rejectReady!: (error: Error) => void
  const ready = new Promise<void>((resolve, reject) => { resolveReady = resolve; rejectReady = reject })
  void ready.catch(() => {})
  let startup = setTimeout(() => fail(new Error("Native desktop connection timed out")), PEER_SETUP_TIMEOUT_MS)

  function closeGrant(): Promise<void> {
    if (!peerId) return Promise.resolve()
    if (grantClosing) return grantClosing
    grantClosing = central.closePeer(peerId).catch(error => {
      grantClosing = undefined
      throw error
    })
    return grantClosing
  }
  function cancel(): void {
    if (closed) return
    closed = true
    localCandidates.stop()
    clearTimeout(startup); clearTimeout(expires); clearTimeout(inputTimeout); unsubscribe()
    localDisconnects.clear(); remoteDisconnects.clear()
    rejectReady(new Error("Native desktop window closed"))
  }
  async function release(): Promise<void> {
    // Grant creation may finish after a display switch or cancellation. Wait for
    // that identity before allowing another attempt to authorize capture.
    await pendingGrant?.catch(() => {})
    await closeGrant()
  }
  function fail(value: unknown): void {
    if (closed) return
    const error = value instanceof Error ? value : new Error(String(value))
    if (selectedCodec && "reason" in error && ["encoder", "decoder", "lowBandwidth"].includes(String(error.reason))) Object.assign(error, { codec: selectedCodec })
    telemetry?.failed()
    rejectReady(error)
    cancel()
    failed(error)
  }
  function transportFailed(error: Error): void {
    // Encoder startup closes the remote peer before its RPC rejection arrives.
    // Preserve that rejection's reason so it can select the next codec.
    if (startPending) startFailure ??= error
    else fail(error)
  }
  function connectionPhase(): string {
    if (!starting) return "before desktop capture was requested"
    if (!started) return "while starting desktop capture"
    if (!videoReady) return "while waiting for the first decoded frame"
    if (!startupInputReady) return "while waiting for input readiness"
    return readyResolved ? "during the desktop session" : "while completing desktop startup"
  }
  async function startCapture(): Promise<void> {
    if (!answerApplied || !connected || starting || closed) return
    starting = true
    startPending = true
    update({ status: "starting" })
    if (closed) return
    // Give capture its full startup budget after grant, SDP, and ICE complete.
    clearTimeout(startup)
    startup = setTimeout(() => fail(remoteTerminalFailure ?? new Error("Native desktop media startup timed out")), DESKTOP_START_TIMEOUT_MS)
    // Freeze live settings when capture starts so later edits compare against them.
    const initial = { ...settings.desired }
    try {
      await central.startPeer(peerId!, {
        displayId: request.displayId, ...(initial.control ? { control: true } : {}),
        ...(audioAvailable ? { audio: initial.audio } : {}),
        ...(selectedCodec === "pyrowave" ? { forceCodec: true } : {}),
      })
    } finally { startPending = false }
    if (closed) return
    const failure = remoteTerminalFailure ?? startFailure
    if (failure) throw failure
    started = true
    sendConfiguration(settings.markStarted(initial))
    finishStartup()
    if (!startupInputReady) inputTimeout = setTimeout(() => fail(new Error("Native desktop input readiness timed out")), 10_000)
  }
  function finishStartup(): void {
    if (!startupInputReady) return
    clearTimeout(inputTimeout)
    if (started && connected && !remoteDisconnected && videoReady && !closed && !readyResolved) {
      readyResolved = true
      telemetry?.connected()
      clearTimeout(startup)
      update({ status: "connected", inputReady: settings.desired.control && inputReady })
      resolveReady()
    }
  }
  function updateConnection(): void {
    if (!readyResolved) return
    const active = connected && !remoteDisconnected
    update({ status: active ? "connected" : "connecting", inputReady: active && settings.desired.control && inputReady })
  }
  function sendConfiguration(next: DesktopLiveSettings | null): void {
    if (!next) return
    update({ settingsError: undefined })
    viewer.send({ type: "configure", control: next.control, audio: next.audio })
  }
  function setControl(enabled: boolean): void {
    if (closed) return
    const next = settings.update({ control: enabled })
    update({ control: enabled, inputReady: enabled && inputReady && connected && !remoteDisconnected, settingsError: undefined })
    sendConfiguration(next)
  }
  function setAudio(enabled: boolean): void {
    if (closed) return
    const active = audioAvailable && enabled
    const next = settings.update({ audio: active })
    update({ audioMuted: !active, settingsError: undefined })
    sendConfiguration(next)
  }
  function canSelectDisplay(displayId: number, preference: CodecPreference): boolean {
    return displays.some(display => display.id === displayId
      && display.codecs.some(codec => viewerCodecs.includes(codec) && (preference === "auto" || codec === preference)))
  }
  async function offer(sdp: string): Promise<void> {
    if (offered) throw new Error("Native desktop sent a second offer")
    offered = true
    if (!selectedCodec) throw new Error("Native desktop offered before codec selection")
    const answer = await central.offerPeer(peerId!, offerDesktopInput(sdp), { codec: selectedCodec, audio: audioAvailable })
    if (closed) return
    const inputProtocol = await selectDesktopInput(answer.sdp, async () => {
      const status = await central.rpc(request.target.teamId, request.target.machineId, "systemStatus", {})
      return status.daemonVersion
    }).catch((error: unknown) => {
      if (!(error instanceof DesktopInputUnavailableError) || settings.desired.control) throw error
      inputUnavailable = error.message
      startupInputReady = true
      return "none" as const
    })
    if (closed) return
    answered = true
    viewer.send({ type: "answer", sdp: answer.sdp, inputProtocol })
    localCandidates.start()
    for (const candidate of remoteCandidates.splice(0)) viewer.send({ type: "candidate", candidate })
    await startCapture()
  }
  function receive(event: ViewerEvent): void {
    if (closed || (remoteTerminalFailure && event.type !== "error")) return
    try {
      switch (event.type) {
        case "offer": void offer(event.sdp).catch(fail); break
        case "candidate": localCandidates.enqueue(event.candidate); break
        case "answerApplied":
          if (!answered) throw new Error("Native desktop applied an unexpected answer")
          answerApplied = true; void startCapture().catch(fail); break
        case "inputReady":
          startupInputReady = true; inputReady = settings.applied?.control ?? settings.desired.control
          update({ inputReady: settings.desired.control && inputReady && connected && !remoteDisconnected }); finishStartup(); break
        case "configured": {
          const settled = settings.settle({ control: event.control, audio: event.audio, failed: event.error !== undefined })
          if (!settled.accepted) break
          inputReady = event.control
          startupInputReady = true
          update({ inputReady: settings.desired.control && inputReady && connected && !remoteDisconnected, settingsError: event.error })
          finishStartup()
          sendConfiguration(settled.next)
          break
        }
        case "inputError": update({ inputError: event.error }); break
        case "videoReady": videoReady = true; finishStartup(); break
        case "connected":
          connected = true; localDisconnects.update("connected")
          finishStartup(); updateConnection(); sendConfiguration(settings.flush()); void startCapture().catch(fail); break
        case "disconnected": connected = false; localDisconnects.update("disconnected"); updateConnection(); break
        case "error": {
          const error = Object.assign(new Error(event.error), event.reason ? { reason: event.reason } : {})
          if (event.reason) fail(error)
          else transportFailed(error)
          break
        }
        case "stats": case "clipboard": case "textInputFocus": break
      }
    } catch (error) { fail(error) }
  }
  const unsubscribe = central.onEvent(event => {
    if ((event.type !== "peerEvent" && event.type !== "peerRevoked") || event.peerId !== peerId || closed) return
    if (event.type === "peerRevoked") {
      // The server sends peer_closed after the host's terminal state. The
      // pending start RPC can still explain the failure and select a new codec.
      if (startPending && remoteTerminalFailure && event.reason === "peer_closed") return
      fail(new Error(event.reason))
      return
    }
    const value = event.event
    if (remoteTerminalFailure && (value.kind !== "error" || !("reason" in value))) return
    try {
      if (value.kind === "iceCandidate" && "candidate" in value) {
        const candidate = value.candidate as IceCandidate
        if (answered) viewer.send({ type: "candidate", candidate })
        else remoteCandidates.push(candidate)
      } else if (value.kind === "error") fail(Object.assign(new Error("error" in value ? String(value.error) : "Remote desktop failed"), "reason" in value ? { reason: value.reason } : {}))
      else if (value.kind === "stateChanged" && "state" in value) {
        const state = String(value.state).toLowerCase()
        if (state === "failed" || state === "closed") {
          remoteTerminalFailure = new Error(`The remote host reported that the WebRTC connection ${state} ${connectionPhase()}`)
          localCandidates.stop()
          if (!startPending) fail(remoteTerminalFailure)
        } else {
          remoteDisconnected = state === "disconnected"
          remoteDisconnects.update(state)
          finishStartup(); updateConnection()
        }
      }
    } catch (error) { fail(error) }
  })
  async function negotiate(): Promise<void> {
    const [machine, capabilities] = await Promise.all([
      central.machines(request.target.teamId).then(machines => {
        const target = machines.find(machine => machine.id === request.target.machineId)
        if (!target) throw new Error("Machine is no longer available in this team")
        return target
      }),
      central.rpc(request.target.teamId, request.target.machineId, "capabilities", {}),
    ])
    if (closed) return
    displays = capabilities.displays
    audioAvailable = capabilities.audio === true
    if (!audioAvailable) settings.update({ audio: false })
    const display = displays.find(display => display.id === request.displayId)
    const availableCodecs = viewerCodecs.filter(codec => display?.codecs.includes(codec))
    update({
      title: machine.name,
      audioAvailable,
      platform: typeof machine.capabilities?.platform === "string" ? machine.capabilities.platform : undefined,
      displays: capabilities.displays.map(({ id, name, displayNumber, width, height }) => ({ id, name, displayNumber, width, height })),
      availableCodecs,
      secureAttention: machine.capabilities?.platform === "win32" && capabilities.secureAttention === true,
    })
    if (policy.codecPreference !== "auto") {
      if (!availableCodecs.includes(policy.codecPreference)) throw new Error("The selected video codec is unavailable for this display. Choose Auto or another codec.")
      selectedCodec = policy.codecPreference
    } else {
      const standardCodecs = ["av1", "h265", "h264"] as const
      const candidates = standardCodecs.some(codec => availableCodecs.includes(codec))
        ? standardCodecs
        : (["pyrowave"] as const)
      selectedCodec = candidates.find(codec => !excluded.has(codec) && availableCodecs.includes(codec))
    }
    if (!selectedCodec || !display) throw new Error("No common native desktop video codec is available")
    update({ codec: selectedCodec })
    if (closed) return
    const creating = central.createPeer(request.target.teamId, machine.id, "desktop")
    pendingGrant = creating.then(grant => { peerId = grant.peerId }, () => {})
    const grant = await creating
    if (closed) return
    telemetry = observePeerGrant("desktop", grant, request.target.teamId)
    const expiry = Date.parse(grant.authorization.expiresAt)
    if (!Number.isFinite(expiry) || expiry <= Date.now()) throw new Error("Desktop authorization has expired")
    expires = setTimeout(() => fail(new Error("Desktop authorization has expired. Reconnect to continue.")), expiry - Date.now())
    viewer.send({
      type: "start", title: machine.name, codec: selectedCodec, control: request.control, relayOnly: false,
      audio: audioAvailable, audioMuted: request.audioMuted,
      width: display.width, height: display.height,
      iceServers: grant.iceServers.map(server => ({
        urls: typeof server.urls === "string" ? [server.urls] : server.urls,
        ...(server.username ? { username: server.username } : {}),
        ...(typeof server.credential === "string" ? { credential: server.credential } : {}),
      })),
    })
  }
  void negotiate().catch(fail)
  return { ready, get inputUnavailable() { return inputUnavailable }, receive, setControl, setAudio, canSelectDisplay, cancel, release }
}
