import assert from "node:assert/strict"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { join, resolve } from "node:path"
import { createInterface } from "node:readline"
import { spawnDesktopViewerChild } from "../src/main/core/native-desktop-process.ts"

// Opens a native window using 64x64 H.264/HEVC/AV1 or 1080p PyroWave fixtures. Set
// DESKFLEET_SMOKE_HARDWARE=1 to encode generated 320x240 pixels with the host's
// hardware encoder. Neither mode captures a desktop or requests permissions.
// The viewer uses its normal decoder selection. Explicit diagnostic decoder
// settings are inherited, so software and hardware runs remain distinguishable.
// DESKFLEET_SMOKE_DURATION_SECONDS observes the valid stream for 1..300 seconds.
// DESKFLEET_SMOKE_VIEWER can point at the executable inside a packaged app.
// To exercise manual PyroWave selection, run
// DESKFLEET_SMOKE_FORCE_CODEC=1 DESKFLEET_SMOKE_CODEC=pyrowave mise run desktop:smoke-native-viewer
const root = resolve(import.meta.dirname, "../../..")
const hardware = process.env.DESKFLEET_SMOKE_HARDWARE === "1"
const codec = process.env.DESKFLEET_SMOKE_CODEC ?? "h264"
const iceAddress = process.env.DESKFLEET_SMOKE_ICE_ADDRESS
assert.ok(["h264", "h265", "av1", "pyrowave"].includes(codec), "unsupported smoke codec")
assert.ok(!hardware || process.platform === "linux", "generated hardware smoke requires Linux")
assert.ok(!hardware || codec !== "pyrowave", "the PyroWave fixture uses its own GPU encoder")
const size = codec === "pyrowave" ? { width: 1920, height: 1080 }
  : hardware ? { width: 320, height: 240 } : { width: 64, height: 64 }
const durationSeconds = Number(process.env.DESKFLEET_SMOKE_DURATION_SECONDS ?? (codec === "pyrowave" ? 12 : 1))
assert.ok(Number.isInteger(durationSeconds) && durationSeconds >= 1 && durationSeconds <= 300,
  "DESKFLEET_SMOKE_DURATION_SECONDS must be an integer from 1 to 300")
const minSubmittedFps = Number(process.env.DESKFLEET_SMOKE_MIN_SUBMITTED_FPS ?? 0)
const requireGpuFrames = process.env.DESKFLEET_SMOKE_REQUIRE_GPU_FRAMES === "1"
assert.ok(Number.isFinite(minSubmittedFps) && minSubmittedFps >= 0, "invalid DESKFLEET_SMOKE_MIN_SUBMITTED_FPS")
const suffix = process.platform === "win32" ? ".exe" : ""
const processes: { child: ChildProcessWithoutNullStreams; kind: "viewer" | "source"; exited: Promise<void> }[] = []
let diagnostics = ""
let complete = false
let connected = false
let failed = false
let result: Stats | undefined

function launch(kind: "viewer" | "source", executable: string): ChildProcessWithoutNullStreams {
  const child = kind === "viewer" ? spawnDesktopViewerChild(executable) : spawn(executable, [], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, DESKFLEET_SMOKE_CAPTURE: "0", DESKFLEET_SMOKE_HARDWARE: hardware ? "1" : "0", DESKFLEET_SMOKE_WINDOWS_SERVICE: "0", DESKFLEET_SMOKE_VIDEO_ONLY: "1", DESKFLEET_SMOKE_CODEC: codec },
  })
  const exited = new Promise<void>(resolveExit => { child.once("close", () => resolveExit()) })
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { diagnostics = (diagnostics + `[${kind}] ${chunk}`).slice(-32_768) })
  processes.push({ child, kind, exited })
  return child
}

interface Candidate { candidate: string; sdpMid?: string | null; sdpMlineIndex?: number | null; sdpMLineIndex?: number | null; usernameFragment?: string | null }
interface Stats {
  decodedFrames: number; submittedFrames: number; droppedFrames: number
  width: number; height: number; maxCandidates?: number
  presentationMode?: string; presentedCommits?: number | null
  observedMs?: number; decodedFps?: number; submittedFps?: number; gpuSubmittedFrames?: number
  droppedDuringObservation?: number
}

try {
  const viewer = launch("viewer", process.env.DESKFLEET_SMOKE_VIEWER ?? join(root, "target/debug", `deskfleet-viewer${suffix}`))
  const source = launch("source", process.env.DESKFLEET_SMOKE_SOURCE ?? join(root, "target/debug/examples", `media_smoke${suffix}`))
  const viewerLines = createInterface({ input: viewer.stdout }), sourceLines = createInterface({ input: source.stdout })
  result = await new Promise<Stats>((resolveResult, rejectResult) => {
    const timer = setTimeout(() => fail(new Error("Native viewer smoke timed out")), 30_000 + durationSeconds * 1000)
    const send = (child: ChildProcessWithoutNullStreams, value: unknown) => { if (!complete) child.stdin.write(`${JSON.stringify(value)}\n`) }
    function fail(error: unknown): void {
      if (complete) return
      complete = true
      clearTimeout(timer)
      rejectResult(error)
    }
    for (const { child, kind } of processes) {
      child.once("error", fail)
      child.stdin.on("error", fail)
      child.once("exit", (code, signal) => fail(new Error(`${kind} exited early (${signal ?? code})`)))
    }
    let offered = false, answered = false, answerApplied = false, inputReady = false
    let observation: { started: number; decodedFrames: number; submittedFrames: number; gpuSubmittedFrames: number; droppedFrames: number } | undefined
    const localCandidates: Candidate[] = [], remoteCandidates: Candidate[] = []
    const sendLocal = (value: Candidate) => {
      if (iceAddress && value.candidate.split(/\s+/)[4] !== iceAddress) return
      const { sdpMlineIndex, sdpMLineIndex, ...candidate } = value
      send(source, { kind: "candidate", candidate: { ...candidate, sdpMLineIndex: sdpMlineIndex ?? sdpMLineIndex } })
    }
    const sendRemote = (value: Candidate) => {
      if (iceAddress && value.candidate.split(/\s+/)[4] !== iceAddress) return
      const { sdpMLineIndex, sdpMlineIndex, ...candidate } = value
      send(viewer, { type: "candidate", candidate: { ...candidate, sdpMlineIndex: sdpMlineIndex ?? sdpMLineIndex } })
    }
    viewerLines.on("line", line => {
      try {
        const event = JSON.parse(line) as { type: string; codecs?: string[]; sdp?: string; candidate?: Candidate; error?: string; reason?: string } & Stats
        switch (event.type) {
          case "capabilities":
            assert.ok(event.codecs?.includes(codec), `native decoder does not support ${codec}`)
            send(viewer, { type: "start", title: `DeskFleet ${codec} native viewer smoke`, codec,
              ...size, iceServers: [], relayOnly: false, control: true,
              ...(process.env.DESKFLEET_SMOKE_FORCE_CODEC === "1" ? { forceCodec: true } : {}) })
            break
          case "offer":
            assert.ok(event.sdp?.toLowerCase().includes(`${codec}/90000`), `viewer must negotiate ${codec}`)
            send(source, { kind: "offer", sdp: event.sdp })
            offered = true
            for (const candidate of localCandidates.splice(0)) sendLocal(candidate)
            break
          case "candidate":
            assert.ok(event.candidate)
            if (offered) sendLocal(event.candidate)
            else localCandidates.push(event.candidate)
            break
          case "connected": connected = true; break
          case "inputReady": inputReady = true; break
          case "answerApplied":
            assert.ok(answered, "viewer must apply the signaled answer")
            answerApplied = true
            for (const candidate of remoteCandidates.splice(0)) sendRemote(candidate)
            break
          case "error": throw new Error(event.error ?? "Native viewer failed")
          case "codecDowngrade": throw new Error(`Native viewer requested a codec downgrade (${event.reason})`)
          case "closed": throw new Error("Native viewer closed before receiving frames")
          case "stats":
            if (!answerApplied || !inputReady || !connected || typeof event.decodedFrames !== "number" || event.decodedFrames < 3
              || typeof event.submittedFrames !== "number" || event.submittedFrames < 3) break
            assert.equal(event.width, size.width)
            assert.equal(event.height, size.height)
            if (event.maxCandidates !== undefined) assert.ok(event.maxCandidates <= 2, "candidate queue exceeded two frames")
            if (event.presentationMode === "wayland-presentation"
              && (typeof event.presentedCommits !== "number" || event.presentedCommits < 3)) break
            observation ??= { started: performance.now(), decodedFrames: event.decodedFrames,
              submittedFrames: event.submittedFrames, gpuSubmittedFrames: event.gpuSubmittedFrames ?? 0, droppedFrames: event.droppedFrames }
            const observedMs = performance.now() - observation.started
            if (observedMs < durationSeconds * 1000) break
            assert.ok(event.submittedFrames > observation.submittedFrames, "viewer stopped submitting frames")
            if (requireGpuFrames) {
              assert.equal((event.gpuSubmittedFrames ?? 0) - observation.gpuSubmittedFrames,
                event.submittedFrames - observation.submittedFrames, "viewer fell back to CPU pixels during the observation")
            }
            const submittedFps = (event.submittedFrames - observation.submittedFrames) * 1000 / observedMs
            assert.ok(submittedFps >= minSubmittedFps,
              `viewer submitted ${submittedFps.toFixed(1)} fps, below the requested ${minSubmittedFps} fps (${event.decodedFrames} decoded, ${event.droppedFrames} dropped from the presentation queue)`)
            complete = true
            clearTimeout(timer)
            resolveResult({
              ...event, observedMs, submittedFps,
              decodedFps: (event.decodedFrames - observation.decodedFrames) * 1000 / observedMs,
              droppedDuringObservation: event.droppedFrames - observation.droppedFrames,
            })
            break
        }
      } catch (error) { fail(error) }
    })
    sourceLines.on("line", line => {
      try {
        const event = JSON.parse(line) as { kind: string; sdp?: string; candidate?: Candidate; error?: string }
        if (event.kind === "answer") {
          assert.ok(event.sdp)
          send(viewer, { type: "answer", sdp: event.sdp })
          answered = true
        } else if (event.kind === "candidate") {
          assert.ok(event.candidate)
          if (answerApplied) sendRemote(event.candidate)
          else remoteCandidates.push(event.candidate)
        } else if (event.kind === "error") throw new Error(event.error ?? "Fixture sender failed")
      } catch (error) { fail(error) }
    })
  }).finally(() => { viewerLines.close(); sourceLines.close() })
} catch (error) {
  failed = true
  if (diagnostics) console.error(diagnostics)
  throw error
} finally {
  complete = true
  const cleanup = await Promise.allSettled(processes.map(async ({ child, kind, exited }) => {
    let forced = false
    let timeout: ReturnType<typeof setTimeout> | undefined
    if (child.exitCode === null && child.signalCode === null) {
      child.stdin.end(`${JSON.stringify(kind === "viewer" ? { type: "close" } : { kind: "close" })}\n`)
      timeout = setTimeout(() => { forced = child.kill("SIGKILL") }, 5_000)
    }
    await exited
    clearTimeout(timeout)
    assert.equal(forced, false, `${kind} required forced termination`)
    assert.equal(child.signalCode, null, `${kind} terminated by ${child.signalCode}`)
    assert.equal(child.exitCode, 0, `${kind} did not exit successfully`)
  }))
  const failures = cleanup.filter((result): result is PromiseRejectedResult => result.status === "rejected").map(result => result.reason)
  if (failures.length) {
    const error = new AggregateError(failures, "Native viewer smoke cleanup failed")
    if (failed) console.error(error)
    else throw error
  }
}
assert.ok(result)
const presentation = result.presentationMode === "wayland-presentation" ? " and Wayland presentation acknowledgements" : ""
console.log(`Native WebRTC viewer: ${hardware ? "generated hardware" : "fixture"} ${codec} receive, decode, input readiness, GPU submission${presentation}, and clean shutdown passed`, result)
