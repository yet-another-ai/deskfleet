import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { monitorEventLoopDelay, performance } from "node:perf_hooks"
import { pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import { createPeer, nativeInfo, type NativePeer, type PeerEvent } from "../crates/node/index.ts"
import { createNativeFileEndpoint } from "../apps/desktop/src/main/core/files-peer.ts"
import { nativeMuxPeer } from "../apps/desktop/src/main/core/mux-peer.ts"
import { FilesChannel } from "../apps/daemon/src/files/channel.ts"
import { FilesService } from "../apps/daemon/src/files/service.ts"
import { AuthorizedMux } from "../apps/daemon/src/peers/authorized-mux.ts"
import { FILES_CHANNEL, type FileEndpoint } from "../packages/protocol/src/files.ts"
import { MUX_LABELS, MUX_PROFILE } from "../packages/protocol/src/mux.ts"
import type { CentralApi, CentralEvent } from "../packages/client/src/central.ts"
import { FileTransferManager } from "../packages/client/src/file-transfers.ts"
import type { FileTransfer, FileTransferRequest } from "../packages/client/src/files.ts"
import { FilesRpcClient } from "../packages/client/src/files-rpc.ts"
import { getMachineMux, type MachineMuxRegistry, type MuxPeerFactory } from "../packages/client/src/mux-client.ts"
import type { MachineFileTarget } from "../packages/client/src/files-signaling.ts"
import { testTurn, watchDescriptors } from "./fixtures/benchmark-turn.ts"
import { impairTurn } from "./fixtures/udp-impairment.ts"
import { acceptMixedStream, mixedLoad, terminalScenarioLoad, type TerminalScenario } from "./fixtures/mixed-mux.ts"

const terminalScenarios = ["none", "silent", "typing", "closed"] as const satisfies readonly TerminalScenario[]
const { values } = parseArgs({ options: {
  gate: { type: "boolean", default: false },
  seed: { type: "string", default: "1051" }, "loss-percent": { type: "string", default: "1" },
  "size-mib": { type: "string", default: "32" }, rounds: { type: "string", default: "3" },
  "rtt-ms": { type: "string", default: "0" },
  "terminal-scenario": { type: "string" },
  implementation: { type: "string" }, label: { type: "string", default: "working-tree" },
  transport: { type: "string", default: "native" }, addon: { type: "string" },
  profile: { type: "boolean", default: false },
  help: { type: "boolean", default: false },
} })
if (values.help) {
  console.log("Usage: mise exec -- node scripts/benchmark-files.ts [--gate] [--seed 1051] [--loss-percent 1] [--size-mib 32] [--rounds 3] [--rtt-ms 0] [--terminal-scenario none|silent|typing|closed|compare] [--label name] [--transport native|mux|legacy|direct] [--addon /absolute/deskfleet.node] [--profile] [--implementation /absolute/snapshot.mjs]\nMeasures native WebRTC uploads/downloads on this machine after connecting, then verifies SHA-256. native/mux exercises the fixed4-v1 Mux transport; legacy exercises the pre-Mux dedicated DataChannel; direct bypasses WebRTC and wire framing. --rtt-ms adds symmetric simulated network RTT on DataChannel frames. --terminal-scenario adds constant Agent history load and compares no terminal, a silent attached terminal, typing resumed after idle, or a closed terminal (compare runs all four). --addon selects a build without replacing the installed addon. --profile adds process CPU, event-loop, filesystem RPC call latency (including its serialized queue), and native send metrics. File generation, connection setup, and hashing are excluded. JSON lines contain each result and medians. --gate requires local test coturn on Linux and enforces mixed Mux throughput, terminal input latency, history progress and resource cleanup with seeded UDP loss, jitter and bandwidth limits.")
  process.exit(0)
}
const sizeMiB = Number(values["size-mib"]), rounds = Number(values.rounds), rttMs = Number(values["rtt-ms"])
assert.ok(Number.isSafeInteger(sizeMiB) && sizeMiB >= 1 && sizeMiB <= 1024, "--size-mib must be an integer from 1 to 1024")
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 20, "--rounds must be an integer from 1 to 20")
assert.ok(Number.isSafeInteger(rttMs) && rttMs >= 0 && rttMs <= 2000, "--rtt-ms must be an integer from 0 to 2000")
assert.ok(["native", "mux", "legacy", "direct"].includes(values.transport), "--transport must be native, mux, legacy, or direct")
const terminalScenarioArg = values["terminal-scenario"]
assert.ok(!terminalScenarioArg || terminalScenarioArg === "compare" || (terminalScenarios as readonly string[]).includes(terminalScenarioArg), "--terminal-scenario must be none, silent, typing, closed, or compare")
if (terminalScenarioArg) assert.ok(["native", "mux"].includes(values.transport) && !values.gate, "--terminal-scenario requires non-gate Mux")

const seed = Number(values.seed), lossPercent = Number(values["loss-percent"])
assert.ok(Number.isSafeInteger(seed) && seed > 0 && seed <= 0xffffffff, "--seed must be a positive u32")
assert.ok(Number.isSafeInteger(lossPercent) && lossPercent >= 1 && lossPercent <= 5, "--loss-percent must be 1 to 5")
if (values.gate) assert.ok(["native", "mux"].includes(values.transport) && !rttMs && !values.implementation, "--gate requires the current Mux and real UDP path")
const turn = values.gate ? testTurn() : undefined
const mixedStreams = Boolean(turn || terminalScenarioArg)
const selectedTerminalScenario = terminalScenarioArg && terminalScenarioArg !== "compare"
  ? terminalScenarioArg as TerminalScenario : undefined

function muxFileEndpoint(registry: MachineMuxRegistry, target: MachineFileTarget): FilesRpcClient {
  return new FilesRpcClient(async (receive, failed) => {
    const stream = await registry.open(target, "files")
    assert.ok(stream, "Mux file stream unavailable")
    stream.onClose = error => failed(error ?? new Error("File Mux stream closed"))
    stream.onData = data => {
      if (typeof data === "string") { failed(new Error("File Mux stream requires binary frames")); stream.close(); return }
      receive(data)
    }
    return {
      send: bytes => stream.send(bytes),
      async close() { stream.onClose = undefined; stream.close() },
    }
  })
}

if (terminalScenarioArg === "compare") {
  const summaries: Array<{ scenario: TerminalScenario; uploadMiBPerSecond: number; downloadMiBPerSecond: number; firstInputRoundTripMs?: number }> = []
  for (const scenario of terminalScenarios) {
    const args: string[] = []
    for (let index = 1; index < process.argv.length; index++) {
      const arg = process.argv[index]!
      if (arg === "--terminal-scenario") { index++; continue }
      if (arg.startsWith("--terminal-scenario=")) continue
      args.push(arg)
    }
    const child = spawn(process.execPath, [...args, "--terminal-scenario", scenario], { stdio: ["ignore", "pipe", "inherit"] })
    let output = ""
    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString()
      output += text
      process.stdout.write(text)
    })
    const code: number = await new Promise((resolveCode, reject) => {
      child.on("error", reject)
      child.on("close", resolveCode)
    })
    assert.equal(code, 0, `terminal scenario ${scenario} failed`)
    const summary = output.split("\n").map(line => {
      try { return JSON.parse(line) as Record<string, unknown> }
      catch { return undefined }
    }).findLast(event => event?.event === "summary")
    assert.ok(summary, `missing summary for ${scenario}`)
    const resume = output.split("\n").map(line => {
      try { return JSON.parse(line) as Record<string, unknown> }
      catch { return undefined }
    }).filter(event => event?.event === "terminal-resume")
    const firstInputRoundTripMs = resume.length
      ? resume.map(event => Number(event!.firstInputRoundTripMs)).sort((a, b) => a - b)[Math.floor(resume.length / 2)]
      : undefined
    summaries.push({
      scenario,
      uploadMiBPerSecond: Number(summary.uploadMiBPerSecond),
      downloadMiBPerSecond: Number(summary.downloadMiBPerSecond),
      firstInputRoundTripMs,
    })
  }
  const baseline = summaries.find(entry => entry.scenario === "none")!
  console.log(JSON.stringify({
    event: "terminal-compare",
    label: values.label,
    transport: values.transport,
    rttMs,
    sizeMiB,
    rounds,
    baseline: { uploadMiBPerSecond: baseline.uploadMiBPerSecond, downloadMiBPerSecond: baseline.downloadMiBPerSecond },
    scenarios: summaries.map(entry => ({
      ...entry,
      uploadRelative: entry.uploadMiBPerSecond / baseline.uploadMiBPerSecond,
      downloadRelative: entry.downloadMiBPerSecond / baseline.downloadMiBPerSecond,
    })),
  }))
  process.exit(0)
}

interface CallMetric { calls: number; bytes: number; totalCallMs: number; maxCallMs: number; errors: number; backpressure: number }
let metrics: Record<string, CallMetric> = {}
const candidates = new Set<string>()
let loadedAddon: string | undefined
let peerCount = 0
async function profiled<T>(name: string, byteLength: number, call: () => Promise<T>): Promise<T> {
  if (!values.profile) return call()
  const metric = metrics[name] ??= { calls: 0, bytes: 0, totalCallMs: 0, maxCallMs: 0, errors: 0, backpressure: 0 }
  metric.calls++; metric.bytes += byteLength
  const started = performance.now()
  try { return await call() }
  catch (error) {
    metric.errors++
    if (/backpressure|send buffer is full/iu.test(error instanceof Error ? error.message : String(error))) metric.backpressure++
    throw error
  } finally {
    const elapsed = performance.now() - started
    metric.totalCallMs += elapsed; metric.maxCallMs = Math.max(metric.maxCallMs, elapsed)
  }
}
function profileEndpoint(endpoint: FileEndpoint, name: string): FileEndpoint {
  if (!values.profile) return endpoint
  return {
    call: (method, params, data) => profiled(`${name}.${method}`, data?.byteLength ?? 0, () => endpoint.call(method, params, data)),
    close: () => endpoint.close(),
  }
}
// The loader is lazy. Intercept only DeskFleet's addon before either endpoint
// initializes it; both native peers then share the explicitly selected build.
const originalDlopen = process.dlopen
if (values.addon || values.profile || turn) {
  process.dlopen = (module, filename, flags) => {
    if (basename(filename) !== "deskfleet.node") return flags === undefined ? originalDlopen(module, filename) : originalDlopen(module, filename, flags)
    const selected = values.addon ? resolve(values.addon) : filename
    if (flags === undefined) originalDlopen(module, selected)
    else originalDlopen(module, selected, flags)
    loadedAddon = selected
    if (values.profile || turn) {
      const holder = module as { exports: typeof import("../crates/node/bindings.d.ts") }
      const native = holder.exports
      holder.exports = { ...native, async createPeer(config: Parameters<typeof createPeer>[0]): Promise<NativePeer> {
        const peer = await native.createPeer(turn ? { ...config, relayOnly: true } : config ?? {}), name = `peer${++peerCount}`
        if (!values.profile) return peer
        const send = peer.sendData.bind(peer)
        const sendData: NativePeer["sendData"] = (label, data, waitForCapacity) =>
          profiled(`${name}.sendData`, data.byteLength, () => send(label, data, waitForCapacity))
        return new Proxy(peer, { get(target, key) {
          if (key === "sendData") return sendData
          const value: unknown = Reflect.get(target, key, target)
          return typeof value === "function" ? value.bind(target) : value
        } })
      } }
    }
  }
}

// A bundled snapshot permits before/after measurements with the exact same harness.
const current = { createPeer, createNativeFileEndpoint, FilesChannel, FilesService, FileTransferManager, FILES_CHANNEL }
const implementation = values.implementation
  ? await import(pathToFileURL(resolve(values.implementation)).href) as typeof current : current
if (turn) nativeInfo() // Initialize the process-wide native runtime before counting descriptors.
const assertReleased = turn ? await watchDescriptors() : undefined
let proxy: Awaited<ReturnType<typeof impairTurn>> | undefined
const bytes = sizeMiB * 1024 * 1024
const directory = await mkdtemp(join(tmpdir(), "deskfleet-files-benchmark-"))
const sourceDirectory = join(directory, "source"), remoteDirectory = join(directory, "remote"), backDirectory = join(directory, "back")
const listeners = new Set<(event: CentralEvent) => void>()
const failures: unknown[] = []
let stopped = false
let daemon: Awaited<ReturnType<typeof createPeer>> | undefined
let channel: FilesChannel | undefined
let mux: AuthorizedMux | undefined
let muxClient: ReturnType<typeof getMachineMux> | undefined
let pumping: Promise<void> | undefined
let manager: FileTransferManager | undefined
const timers = new Set<ReturnType<typeof setTimeout>>()
const oneWayMs = rttMs / 2
function scheduleDelivery(work: () => void): void {
  if (oneWayMs <= 0) { work(); return }
  const timer = setTimeout(() => {
    timers.delete(timer)
    if (!stopped) work()
  }, oneWayMs)
  timers.add(timer)
}
const results: Array<{ direction: "upload" | "download"; round: number; seconds: number; mibPerSecond: number; mbPerSecond: number }> = []

async function hash(path: string): Promise<string> {
  const digest = createHash("sha256")
  for await (const chunk of createReadStream(path)) digest.update(chunk)
  return digest.digest("hex")
}
async function closePeer(): Promise<void> {
  if (stopped) return
  stopped = true
  for (const timer of timers) clearTimeout(timer)
  timers.clear()
  await Promise.all([mux?.close(), channel?.close(), daemon?.close()])
  await pumping
}
async function complete(id: string): Promise<FileTransfer> {
  return new Promise((resolveTransfer, reject) => {
    let unsubscribe = () => {}
    const timer = setTimeout(() => { unsubscribe(); reject(new Error("Transfer benchmark timed out")) }, 5 * 60_000)
    const inspect = (jobs: FileTransfer[]) => {
      const job = jobs.find(value => value.id === id)
      if (!job || ["queued", "preparing", "transferring"].includes(job.state)) return
      clearTimeout(timer); unsubscribe()
      if (job.state === "completed") resolveTransfer(job)
      else reject(new Error(`Transfer ${job.state}: ${job.error}`))
    }
    unsubscribe = manager!.onChanged(inspect)
    void manager!.transfers().then(inspect, error => { clearTimeout(timer); unsubscribe(); reject(error) })
  })
}
async function measure(direction: "upload" | "download", round: number, request: FileTransferRequest, destination: string, expected: string): Promise<void> {
  metrics = {}
  const cpuBefore = process.cpuUsage(), loopBefore = performance.eventLoopUtilization()
  const delay = values.profile ? monitorEventLoopDelay({ resolution: 10 }) : undefined
  delay?.enable()
  const started = performance.now()
  let result: FileTransfer
  try { result = await complete(await manager!.enqueue(request)) }
  finally { delay?.disable() }
  const seconds = (performance.now() - started) / 1000
  const cpu = process.cpuUsage(cpuBefore), loop = performance.eventLoopUtilization(loopBefore)
  const profile = values.profile ? {
    cpuUserMs: cpu.user / 1000, cpuSystemMs: cpu.system / 1000,
    cpuCoreEquivalent: (cpu.user + cpu.system) / (seconds * 1_000_000),
    eventLoopUtilization: loop.utilization, eventLoopActiveMs: loop.active, eventLoopIdleMs: loop.idle,
    eventLoopDelayMeanMs: Number.isFinite(delay!.mean) ? delay!.mean / 1_000_000 : null,
    eventLoopDelayP99Ms: delay!.percentile(99) / 1_000_000, eventLoopDelayMaxMs: delay!.max / 1_000_000,
    calls: metrics,
  } : undefined
  assert.equal(result.transferredBytes, bytes)
  assert.equal(result.totalBytes, bytes)
  assert.equal(await hash(destination), expected, "Transferred file SHA-256 differs")
  const measurement = { direction, round, seconds, mibPerSecond: sizeMiB / seconds, mbPerSecond: bytes / 1_000_000 / seconds }
  results.push(measurement)
  console.log(JSON.stringify({ event: "result", label: values.label, transport: values.transport, rttMs, sizeMiB, terminalScenario: selectedTerminalScenario, ...measurement, sha256: expected, profile }))
}

try {
  if (turn) proxy = await impairTurn(turn, seed, lossPercent)
  await Promise.all([mkdir(sourceDirectory), mkdir(remoteDirectory), mkdir(backDirectory)])
  const source = join(sourceDirectory, "payload.bin")
  const output = await open(source, "wx")
  try {
    // A fixed pseudorandom block gives repeated runs identical file contents.
    const block = Buffer.allocUnsafe(1024 * 1024)
    let seed = 0x9e3779b9
    for (let offset = 0; offset < block.length; offset += 4) {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5
      block.writeUInt32LE(seed >>> 0, offset)
    }
    for (let offset = 0; offset < bytes; offset += block.length) await output.writeFile(block)
  } finally { await output.close() }
  const expected = await hash(source)

  const target = { kind: "machine", teamId: "benchmark", machineId: "loopback" } as const
  const remoteService = profileEndpoint(new implementation.FilesService(), "remoteService")
  let remote: FileEndpoint = remoteService
  if (values.transport !== "direct") {
    const useMux = values.transport !== "legacy"
    const peerId = useMux ? "benchmark-mux" : "benchmark-files"
    daemon = await implementation.createPeer(proxy ? { iceServers: [proxy.server] } : {})
    const peer = daemon
    if (useMux) {
      mux = new AuthorizedMux({
        peer,
        authorize() {},
        failed: error => { if (!stopped) failures.push(error) },
        create(stream) {
          if (mixedStreams && stream.purpose !== "files") return acceptMixedStream(stream)
          assert.equal(stream.purpose, "files")
          const streamChannel = new implementation.FilesChannel(
            remoteService,
            data => stream.send(data),
            () => {},
            error => { if (!stopped) failures.push(error); stream.close(error instanceof Error ? error : new Error(String(error))) },
          )
          return {
            receive(data) {
              if (typeof data === "string") throw new Error("Files require binary frames")
              streamChannel.receive(data, false)
            },
            close: () => streamChannel.close(),
          }
        },
      })
    } else {
      channel = new implementation.FilesChannel(
        remoteService,
        data => peer.sendData(implementation.FILES_CHANNEL, Buffer.from(data.buffer, data.byteOffset, data.byteLength), true),
        () => {},
        error => { if (!stopped) failures.push(error) },
      )
    }
    const receiver = channel, muxServer = mux
    const muxLabels = new Set<string>(Object.values(MUX_LABELS))
    pumping = (async () => {
      while (!stopped) {
        const event: PeerEvent | null = await peer.nextEvent()
        if (!event || stopped) return
        if (event.kind === "iceCandidate" && event.candidate) {
          candidates.add(event.candidate.candidate)
          const candidate = { kind: "iceCandidate" as const, candidate: event.candidate }
          for (const listener of listeners) listener({ type: "peerEvent", peerId, event: candidate })
        } else if (useMux && event.label && muxLabels.has(event.label)) {
          if (event.kind === "data") {
            const copy: PeerEvent = { ...event, data: Buffer.from(event.data!) }
            scheduleDelivery(() => muxServer!.receive(copy))
          } else muxServer!.receive(event)
        } else if (!useMux && event.kind === "data" && event.label === implementation.FILES_CHANNEL) {
          const copy = Buffer.from(event.data!)
          const delayMs = rttMs
          if (delayMs > 0) {
            const timer = setTimeout(() => { timers.delete(timer); if (!stopped) receiver!.receive(copy, event.isString) }, delayMs)
            timers.add(timer)
          } else receiver!.receive(copy, event.isString)
        } else if (event.kind === "error") throw new Error(event.error)
      }
    })().catch(error => { if (!stopped) failures.push(error) })
    const central = {
      async machines(teamId: string) {
        assert.equal(teamId, target.teamId)
        return useMux ? [{ id: target.machineId, teamId: target.teamId, name: "loopback", online: true, capabilities: { mux: MUX_PROFILE, muxServer: MUX_PROFILE } }] : []
      },
      async createPeer(_team: string, _machine: string, purpose: string) {
        assert.equal(purpose, useMux ? "mux" : "files")
        return { peerId, authorization: { expiresAt: new Date(Date.now() + 30 * 60_000).toISOString() }, iceServers: turn ? [turn] : [] }
      },
      onEvent(listener: (event: CentralEvent) => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      offerPeer: async (_id: string, sdp: string) => ({ sdp: await peer.answerOffer(sdp) }),
      candidatePeer: async (_id: string, candidate: Parameters<typeof peer.addIceCandidate>[0]) => {
        candidates.add(candidate.candidate)
        return peer.addIceCandidate(candidate)
      },
      closePeer,
    } as unknown as CentralApi
    if (useMux) {
      const peerFactory: MuxPeerFactory = oneWayMs > 0
        ? (iceServers, events) => nativeMuxPeer(iceServers, {
            ...events,
            data(lane, data) {
              const copy = data.slice()
              scheduleDelivery(() => events.data(lane, copy))
            },
          })
        : nativeMuxPeer
      muxClient = getMachineMux(central, peerFactory)
      // File transfers must share this registry. createNativeFileEndpoint hardcodes
      // nativeMuxPeer and would open a second peer when --rtt-ms wraps the factory.
      remote = muxFileEndpoint(muxClient, target)
    } else {
      remote = implementation.createNativeFileEndpoint(central, target)
    }
  }
  const local = profileEndpoint(new implementation.FilesService(), "localService")
  manager = new implementation.FileTransferManager({ endpoint: async value => value.kind === "local" ? local : remote, chooseLocalDirectory: async () => null })
  // Both endpoint creation and the ICE/DTLS/DataChannel handshake finish before timing.
  await manager.list({ kind: "local" }, sourceDirectory)
  await manager.list(target, remoteDirectory)
  console.log(JSON.stringify({ event: "ready", label: values.label, implementation: values.implementation ?? "working-tree", sizeMiB, rounds, rttMs, terminalScenario: selectedTerminalScenario, node: process.versions.node, platform: process.platform, architecture: process.arch, transport: values.transport, addon: loadedAddon ?? values.addon ?? "installed", nativePeers: values.profile ? peerCount : undefined, candidates: values.profile ? [...candidates] : undefined, includes: "enqueue through destination commit; excludes setup and hash", callLatency: values.profile ? "includes FilesService queue wait; totals overlap and are not CPU time" : undefined }))
  const run = turn ? await mixedLoad(muxClient!, target)
    : selectedTerminalScenario ? await terminalScenarioLoad(muxClient!, target, selectedTerminalScenario)
      : (_direction: string, transfer: () => Promise<void>) => transfer()
  if (proxy) {
    assert.equal(peerCount, 2, "All Mux lanes must share one native peer pair")
    assert.ok(candidates.size >= 2, "Both peers must gather TURN candidates")
    for (const candidate of candidates) assert.match(candidate, / typ relay(?: |$)/u)
    proxy.enable()
  }
  for (let round = 1; round <= rounds; round++) {
    const uploaded = join(remoteDirectory, String(round)), downloaded = join(backDirectory, String(round))
    await Promise.all([mkdir(uploaded), mkdir(downloaded)])
    await run("upload", () => measure("upload", round, { source: { target: { kind: "local" }, path: source }, destination: { target, path: uploaded }, kind: "file" }, join(uploaded, "payload.bin"), expected))
    await run("download", () => measure("download", round, { source: { target, path: join(uploaded, "payload.bin") }, destination: { target: { kind: "local" }, path: downloaded }, kind: "file" }, join(downloaded, "payload.bin"), expected))
  }
  assert.deepEqual(failures, [])
  if (proxy) {
    proxy.verify(bytes * rounds)
    for (const result of results) assert.ok(result.mibPerSecond >= 0.025, `${result.direction}: throughput below 0.025 MiB/s`)
  }
  const median = (direction: "upload" | "download") => {
    const rates = results.filter(result => result.direction === direction).map(result => result.mibPerSecond).sort((a, b) => a - b)
    const middle = Math.floor(rates.length / 2)
    return rates.length % 2 ? rates[middle]! : (rates[middle - 1]! + rates[middle]!) / 2
  }
  console.log(JSON.stringify({ event: "summary", label: values.label, transport: values.transport, rttMs, sizeMiB, rounds, terminalScenario: selectedTerminalScenario, uploadMiBPerSecond: median("upload"), downloadMiBPerSecond: median("download") }))
} finally {
  try { await manager?.close() }
  finally {
    try { await muxClient?.close() }
    finally {
      try { await closePeer() }
      finally {
        process.dlopen = originalDlopen
        try {
          await proxy?.close()
          if (assertReleased) {
            await assertReleased()
            const entries = await readdir(directory, { recursive: true })
            assert.deepEqual(entries.filter(path => basename(path).startsWith(".deskfleet-transfer-")), [], "Staging directories leaked")
          }
        } finally { await rm(directory, { recursive: true, force: true }) }
      }
    }
  }
}
