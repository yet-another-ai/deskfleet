import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { pathToFileURL } from "node:url"

const stages = [
  ...["linux", "darwin", "win32", "macos-x64", "macos-arm64"].map(target => ({
    script: "stage-native-ui.ts",
    platform: target === "macos-x64" ? "darwin" : target === "macos-arm64" ? "linux" : target,
    output: "native",
    crossTarget: target === "macos-x64" ? "macos-x64" : target === "macos-arm64" ? "macos-arm64" : undefined,
    rustTarget: target === "macos-x64" ? "x86_64-apple-darwin" : target === "macos-arm64" ? "aarch64-apple-darwin" : "fixture-target",
    binaries: [target === "win32" ? "deskfleet-native-ui.exe" : "deskfleet-native-ui"],
  })),
  {
    script: "stage-windows-service.ts", platform: "win32", output: "windows",
    crossTarget: undefined, rustTarget: "fixture-target",
    binaries: ["deskfleet-desktop-service.exe", "deskfleet-maintenance-service.exe"],
  },
]

for (const stage of stages) {
  for (const mode of ["local", "prebuilt", "missing"] as const) {
    const cross = stage.crossTarget
    test(`${stage.script} on ${cross ?? stage.platform}: ${mode}`, context => {
      const root = mkdtempSync(join(tmpdir(), "deskfleet-native-staging-"))
      context.after(() => rmSync(root, { recursive: true, force: true }))
      const scripts = join(root, "apps/desktop/scripts")
      const release = join(root, "target", stage.rustTarget, "release")
      mkdirSync(scripts, { recursive: true })
      mkdirSync(release, { recursive: true })
      mkdirSync(join(root, "apps/desktop/build"), { recursive: true })
      copyFileSync(join(import.meta.dirname, "../apps/desktop/build/target.ts"), join(root, "apps/desktop/build/target.ts"))
      const script = join(scripts, stage.script)
      copyFileSync(join(import.meta.dirname, "../apps/desktop/scripts", stage.script), script)
      const binaries = stage.binaries.map(name => join(release, name))
      const calls = join(root, "cargo-calls")
      if (mode !== "missing") {
        for (const binary of binaries) writeFileSync(binary, "existing binary")
      }

      // Run the real staging entry point with a fake compiler, without compiling
      // Rust or changing this checkout's build output. Each OS branch is isolated.
      const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import childProcess from "node:child_process"
        import { writeFileSync } from "node:fs"
        import { syncBuiltinESMExports } from "node:module"
        Object.defineProperty(process, "platform", { value: ${JSON.stringify(stage.platform)} })
        childProcess.execFileSync = (command, args, options) => {
          if (command === "rustc") return "fixture-target\\n"
          if (command !== "cargo") throw new Error("Unexpected command: " + command)
          writeFileSync(${JSON.stringify(calls)}, JSON.stringify({ args, minOS: options.env?.MACOSX_DEPLOYMENT_TARGET }))
          for (const binary of ${JSON.stringify(binaries)}) writeFileSync(binary, "freshly compiled binary")
        }
        syncBuiltinESMExports()
        await import(${JSON.stringify(pathToFileURL(script).href)})
      `], {
        encoding: "utf8",
        env: {
          ...process.env, DESKFLEET_BUILD_PLATFORM: cross,
          DESKFLEET_NATIVE_PREBUILT: mode === "local" ? undefined : "1", WINDOWS_SERVICE_SIGNING_KEY: "",
        },
      })
      assert.ifError(result.error)
      const outputs = stage.binaries.map(name => join(root, "apps/desktop/out", stage.output, name))
      if (mode === "missing") {
        assert.notEqual(result.status, 0)
        assert.match(result.stderr, /ENOENT/)
        for (const output of outputs) assert.equal(existsSync(output), false)
      } else {
        assert.equal(result.status, 0, result.stderr)
        for (const output of outputs) {
          assert.equal(readFileSync(output, "utf8"), mode === "local" ? "freshly compiled binary" : "existing binary")
        }
      }
      assert.equal(existsSync(calls), mode === "local")
      if (cross && mode === "local") {
        const cargo = JSON.parse(readFileSync(calls, "utf8"))
        assert.deepEqual(cargo.args.slice(-2), ["--target", stage.rustTarget])
        assert.equal(cargo.minOS, "11.0")
      }
    })
  }
}
