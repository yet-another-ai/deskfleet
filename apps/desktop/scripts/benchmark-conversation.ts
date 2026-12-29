import { app, BrowserWindow, contentTracing } from "electron"
import { writeFile } from "node:fs/promises"
import { resolve } from "node:path"

interface Configuration { url: string; output: string; turns: number[]; rounds: number; chunks: number; intervalMs: number; expanded: boolean; scroll: string; profile: boolean; trace: boolean; capture?: boolean; isolated?: { renderer: string; corpus: string; repeats: number } }
const config: Configuration = JSON.parse(process.argv[2]!)
app.setPath("userData", resolve(config.output, "electron-profile"))
app.commandLine.appendSwitch("disable-renderer-backgrounding")
app.commandLine.appendSwitch("disable-background-timer-throttling")
app.on("window-all-closed", () => {})
async function main(): Promise<void> {
 await app.whenReady()
 const results: unknown[] = []
 try {
  for (const turns of config.turns) {
    for (let round = 0; round < config.rounds; round++) {
      const window = new BrowserWindow({ show: false, width: 1280, height: 900, useContentSize: true,
        webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true },
      })
      try {
        window.webContents.setFrameRate(60)
        const rendererErrors: string[] = []
        const capturePrefix = "__deskfleet_scrollback_capture__:"
        window.webContents.on("console-message", event => {
          if (event.level === "error") {
            console.error(event.message)
            rendererErrors.push(event.message)
          }
          if (!config.capture || !event.message.startsWith(capturePrefix)) return
          const name = event.message.slice(capturePrefix.length)
          void (async () => {
            let failure: string | undefined
            try {
              if (!["top", "middle", "bottom", "located-thought"].includes(name)) throw new Error(`Unknown screenshot checkpoint: ${name}`)
              // rAF runs before paint, and the first delivered image may already
              // be in flight. Wait for paint, then request a fresh screenshot.
              await new Promise<void>(done => {
                window.webContents.once("paint", () => done())
                window.webContents.invalidate()
              })
              const screenshot = await window.webContents.capturePage()
              await writeFile(resolve(config.output, `${turns}-${round + 1}-scrollback-${name}.png`), screenshot.toPNG())
            } catch (error) { failure = String(error) }
            await window.webContents.executeJavaScript(failure
              ? `window.__scrollbackCapture.reject(new Error(${JSON.stringify(failure)}))`
              : "window.__scrollbackCapture.resolve()")
          })().catch(error => { console.error(error); window.destroy() })
        })
        await window.loadURL(config.url)
        await window.webContents.executeJavaScript("window.benchmarkReady")
        if (config.capture) await window.webContents.executeJavaScript(`
          window.captureConversationScrollback = name => new Promise((resolve, reject) => {
            window.__scrollbackCapture = { resolve, reject };
            console.info(${JSON.stringify(capturePrefix)} + name);
          });
          void 0;
        `)
        if (config.trace) await contentTracing.startRecording({ included_categories: ["devtools.timeline", "disabled-by-default-devtools.timeline", "blink.user_timing"] })
        if (config.profile) {
          window.webContents.debugger.attach("1.3")
          await window.webContents.debugger.sendCommand("Profiler.enable")
          await window.webContents.debugger.sendCommand("Profiler.start")
        }
        const options = { turns, chunks: config.chunks, intervalMs: config.intervalMs, expanded: config.expanded, scroll: config.scroll }
        const result = await Promise.race([
          window.webContents.executeJavaScript(config.isolated
            ? `window.runIsolatedMarkdownBenchmark(${JSON.stringify({ ...config.isolated, chunks: config.chunks, intervalMs: config.intervalMs })})`
            : `window.runConversationBenchmark(${JSON.stringify(options)}, true)`),
          new Promise((_, reject) => { const timer = setTimeout(() => reject(new Error("Benchmark exceeded 180 seconds")), 180_000); timer.unref() }),
        ])
        const gate = config.scroll === "gate"
        if (gate || config.scroll === "wheel") {
          const contents = window.webContents
          if (!contents.debugger.isAttached()) contents.debugger.attach("1.3")
          if (gate) {
            await contents.debugger.sendCommand("HeapProfiler.collectGarbage")
            result.initialHeap = await contents.debugger.sendCommand("Runtime.getHeapUsage")
            await contents.executeJavaScript("window.startStream()")
            for (let index = 0; index < 24; index++) {
              const terminal = index % 2 === 0
              const point = await contents.executeJavaScript(`window.tabTarget(${terminal})`)
              for (const type of ["mousePressed", "mouseReleased"]) {
                await contents.debugger.sendCommand("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 })
              }
              await contents.executeJavaScript(`window.switched(${terminal})`)
            }
            await contents.executeJavaScript("window.streamFinished()")
            if (rendererErrors.length) throw new Error("Renderer reported an error while streaming")
          }
          let gestures = 0
          const deltas = [-result.wheelDelta, result.wheelDelta]
          if (gate) deltas.unshift(result.wheelDelta)
          for (const deltaY of deltas) {
            for (let n = 0; ; n++) {
              if (n === (gate ? 600 : 250)) throw new Error(`Wheel failed to reach the ${deltaY < 0 ? "start" : "end"}`)
              await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseWheel", x: gate ? 160 : 640, y: 400, deltaX: 0, deltaY, pointerType: "mouse",
              })
              const sample = await contents.executeJavaScript(`window.checkWheel(${deltaY})`)
              if (sample.wheels !== ++gestures) throw new Error("Missing native wheel event")
              if (sample.reached) { Object.assign(result, sample); break }
            }
          }
          if (gate) {
            if (rendererErrors.length) throw new Error("Renderer reported an error during paging")
            Object.assign(result, await contents.executeJavaScript("window.finished()"))
          } else if (turns === 0) {
            const steps: number[] = await contents.executeJavaScript("window.startInterleaved()")
            for (const [i, deltaY] of steps.entries()) {
              await contents.debugger.sendCommand("Input.dispatchMouseEvent", {
                type: "mouseWheel", x: 640, y: 400, deltaX: 0, deltaY, pointerType: "mouse",
              })
              const sample = await contents.executeJavaScript(`window.checkInterleaved(${deltaY})`)
              if (sample.gestures !== i + 1) throw new Error("Missing native subagent wheel event")
              result.interleavedDriftPx = sample.drift
            }
          } else if (turns === 36) {
            // Exercise native tab order only after the wheel round trip.
            await contents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true })
            await contents.executeJavaScript("window.startTab()")
            for (const type of ["rawKeyDown", "keyUp"]) {
              await contents.debugger.sendCommand("Input.dispatchKeyEvent", { type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 })
            }
            result.tabTarget = await contents.executeJavaScript("window.checkTab()")
          }
        }
        if (config.trace) await contentTracing.stopRecording(resolve(config.output, `${turns}-${round + 1}.pftrace`))
        if (config.profile) {
          const { profile } = await window.webContents.debugger.sendCommand("Profiler.stop")
          await writeFile(resolve(config.output, `${turns}-${round + 1}.cpuprofile`), JSON.stringify(profile))
        }
        if (!config.isolated) {
          if (!window.webContents.debugger.isAttached()) window.webContents.debugger.attach("1.3")
          await window.webContents.debugger.sendCommand("HeapProfiler.collectGarbage")
          result.heap = await window.webContents.debugger.sendCommand("Runtime.getHeapUsage")
          result.domCounters = await window.webContents.debugger.sendCommand("Memory.getDOMCounters")
        }
        results.push({ ...options, round: round + 1, electron: process.versions.electron, chrome: process.versions.chrome, ...result })
        await writeFile(resolve(config.output, "results.json"), JSON.stringify(results, null, 2))
        console.log(`Completed ${turns} historical turns, round ${round + 1}/${config.rounds}`)
      } finally { window.destroy() }
    }
  }
  app.exit(0)
 } catch (error) {
  console.error(error)
  app.exit(1)
 }
}
void main()
