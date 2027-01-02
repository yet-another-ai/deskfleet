import { execFileSync } from "node:child_process"
import { access, chmod, copyFile, readdir, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { stripTypeScriptTypes } from "node:module"
import { join, resolve } from "node:path"

const DEVELOPMENT_ARTIFACT = /\.(?:map|pdb)$/iu
const TYPE_DECLARATION = /\.d\.(?:ts|mts|cts)$/iu
const MULTI_TARGET_PREBUILDS = [
  "node-pty/prebuilds",
  "@deepseek-ai/libreoffice-kit/frame-forwarding/prebuilds",
]

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

export type DshCrossTarget = "macos-arm64" | "macos-x64"

/**
 * Remove files that only serve development tooling or other OS/CPU targets. The
 * deployed tree is a runtime dependency graph; source maps, type declarations,
 * debug symbols, foreign prebuilds, and the WASM fallback when a native
 * LibreOffice engine is present are not loaded by DSH. TypeScript sources stay
 * because the plugin loader resolves them alongside emitted JavaScript.
 */
export async function pruneDshArtifacts(
  directory: string,
  platformArch = `${process.platform}-${process.arch}`,
): Promise<void> {
  const modules = join(directory, "node_modules")
  for (const relative of MULTI_TARGET_PREBUILDS) {
    const prebuilds = join(modules, relative)
    if (!await exists(prebuilds)) continue
    for (const entry of await readdir(prebuilds, { withFileTypes: true })) {
      if (entry.name !== platformArch) {
        await rm(join(prebuilds, entry.name), { recursive: true, force: true })
      }
    }
  }
  if (await exists(join(modules, "@deepseek-ai", `libreoffice-kit-${platformArch}`))) {
    await rm(join(modules, "@deepseek-ai", "libreoffice-kit-wasm"), { recursive: true, force: true })
  }
  await pruneFiles(directory)
}

async function pruneFiles(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) {
      await pruneFiles(path)
    } else if (entry.isFile() && (DEVELOPMENT_ARTIFACT.test(entry.name) || TYPE_DECLARATION.test(entry.name))) {
      await unlink(path)
    }
  }
}

export async function stageDshHelpers(destination: string): Promise<void> {
  // Node does not strip TypeScript beneath an installed node_modules tree.
  for (const name of ["helper", "desktop-routes", "desktop-acp", "windows-acl"]) {
    const source = await readFile(join(import.meta.dirname, `src/${name}.ts`), "utf8")
    const js = stripTypeScriptTypes(source, { mode: "strip" }).replace(/(from "\.\/[^"]+)\.ts"/g, '$1.js"')
    await writeFile(join(destination, `${name}.js`), js)
  }
  await copyFile(join(import.meta.dirname, "src/account-acp.yml"), join(destination, "account-acp.yml"))
  await copyFile(join(import.meta.dirname, "src/credentials-acp.yml"), join(destination, "credentials-acp.yml"))
}

/** Preserve the dynamic plugins and native helpers for the Desktop runtime. */
export async function stageDsh(destination: string, target?: DshCrossTarget): Promise<void> {
  const root = resolve(import.meta.dirname, "../..")
  await rm(destination, { recursive: true, force: true })
  const darwinCpu = target === "macos-x64" ? "x64" : target === "macos-arm64" ? "arm64" : undefined
  // Use the dedicated deploy lockfile; legacy deploy re-resolves packages from registry metadata.
  // Workspace installation already validates supply-chain policy. Trust that locked graph so
  // offline deployment does not require a second set of registry metadata. Unused UI patches
  // are allowed because they are outside this production dependency graph.
  execFileSync("mise", ["exec", "--", "pnpm",
    "--filter", "@deskfleet/dsh-runtime", "deploy", "--prod",
    "--node-linker=hoisted", "--offline", "--frozen-lockfile", "--trust-lockfile",
    // Select only the target prebuilds. Install scripts would detect the build host.
    ...(darwinCpu ? ["--os=darwin", `--cpu=${darwinCpu}`, "--ignore-scripts"] : []),
    destination,
  ], { cwd: root, env: { ...process.env, PNPM_CONFIG_ALLOW_UNUSED_PATCHES: "true" }, stdio: "inherit" })
  if (darwinCpu) {
    // Mirror dsh-subprocess-local's host-specific postinstall for the target PTY.
    await chmod(join(destination, `node_modules/node-pty/prebuilds/darwin-${darwinCpu}/spawn-helper`), 0o755)
  }
  await pruneDshArtifacts(destination, target === "macos-x64" ? "darwin-x64" : `${process.platform}-${process.arch}`)
  await stageDshHelpers(destination)
}
