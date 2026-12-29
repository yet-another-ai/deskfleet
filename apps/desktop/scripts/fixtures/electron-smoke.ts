import assert from "node:assert/strict"
import { spawn, type ChildProcess } from "node:child_process"
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises"
import { createRequire } from "node:module"
import { join, relative, resolve } from "node:path"
import { build, type BuildOptions } from "esbuild"

const root = resolve(import.meta.dirname, "../../../..")
export const rendererDirectory = resolve(import.meta.dirname, "../../out/renderer")

export async function createSmokeOutput(name: string) {
  const outputDirectory = join(root, "target", `${name}-smoke`)
  // Match out/main so Electron can resolve ../../build icons and desktop dependencies.
  const runtimeRoot = resolve(import.meta.dirname, "../../out")
  await Promise.all([mkdir(outputDirectory, { recursive: true }), mkdir(runtimeRoot, { recursive: true })])
  const directory = await realpath(await mkdtemp(join(runtimeRoot, "runtime-")))
  return {
    directory, outputDirectory,
    async cleanup() {
      // Only the fresh runtime is disposable. Keep screenshots and results.
      assert.match(relative(await realpath(runtimeRoot), directory), /^runtime-[^\\/]+$/)
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    },
  }
}

export function buildSmokeFixture(entry: string, outfile: string, options?: Pick<BuildOptions, "banner" | "external">) {
  return build({
    entryPoints: [join(import.meta.dirname, entry)], outfile, bundle: true, platform: "node",
    format: outfile.endsWith(".cjs") ? "cjs" : "esm", external: ["electron"], target: "node24", ...options,
  })
}

interface PhaseOptions {
  label?: string
  errorPrefix?: string
  attach?: (child: ChildProcess) => (() => Promise<void>) | undefined
}

export function createElectronSmoke<Result>(
  name: string, directory: string, timeoutMs: number,
  options: { clearRunAsNode?: boolean; windowsHide?: boolean } = {},
) {
  const executable = createRequire(import.meta.url)("electron") as string
  const profileDirectory = join(directory, "profile")
  const mainPath = join(directory, "main.mjs")
  let diagnostics = ""
  let close: (() => Promise<void>) | undefined

  function start(context: object, { label = name, errorPrefix = "", attach }: PhaseOptions = {}) {
    const env = options.clearRunAsNode ? { ...process.env } : process.env
    if (options.clearRunAsNode) delete env.ELECTRON_RUN_AS_NODE
    const child = spawn(executable, [mainPath, `--user-data-dir=${profileDirectory}`, `--${name}-smoke-context=${JSON.stringify(context)}`], {
      cwd: root, env, windowsHide: options.windowsHide, stdio: ["ignore", "ignore", "pipe", "ipc"],
    })
    const exited = new Promise<void>(resolveExit => {
      child.once("exit", () => resolveExit())
      child.once("error", () => resolveExit())
    })
    child.stderr?.setEncoding("utf8").on("data", (data: string) => { diagnostics += data })
    let detach: (() => Promise<void>) | undefined
    close = async () => {
      if (child.exitCode === null && child.signalCode === null) {
        if (child.connected) child.send({ close: true })
        const timer = setTimeout(() => child.kill("SIGKILL"), 3_000)
        await exited
        clearTimeout(timer)
      }
      await detach?.()
    }
    detach = attach?.(child)
    return new Promise<Result>((resolveResult, reject) => {
      const timer = setTimeout(() => reject(new Error(`Electron ${label} smoke timed out`)), timeoutMs)
      const fail = (error: unknown) => { clearTimeout(timer); reject(error) }
      child.once("error", fail)
      child.once("exit", code => fail(new Error(`Electron exited early (${code})`)))
      child.on("message", (message: { result?: Result; error?: string }) => {
        if (message.error) fail(new Error(errorPrefix + message.error))
        if (message.result) { clearTimeout(timer); resolveResult(message.result) }
      })
    })
  }

  async function stop() {
    const finish = close
    close = undefined
    await finish?.()
  }

  async function run(context: object, options?: PhaseOptions) {
    try { return await start(context, options) }
    finally { await stop() }
  }

  return {
    profileDirectory, mainPath, start, stop, run,
    printDiagnostics() { if (diagnostics) console.error(diagnostics) },
  }
}
