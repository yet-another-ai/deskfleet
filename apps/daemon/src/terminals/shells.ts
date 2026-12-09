import { constants } from "node:fs"
import { access, readFile, stat } from "node:fs/promises"
import { userInfo } from "node:os"
import { basename, isAbsolute, win32 } from "node:path"
import type { HostShellOption } from "@deskfleet/protocol/host-settings"

const UNIX_COMMON_SHELLS = [
  "/opt/homebrew/bin/zsh",
  "/opt/homebrew/bin/bash",
  "/opt/homebrew/bin/fish",
  "/opt/homebrew/bin/nu",
  "/usr/local/bin/zsh",
  "/usr/local/bin/bash",
  "/usr/local/bin/fish",
  "/usr/local/bin/nu",
]

const WINDOWS_SHELL_NAMES: Record<string, string> = {
  "pwsh.exe": "PowerShell 7",
  "powershell.exe": "Windows PowerShell",
  "cmd.exe": "Command Prompt",
  "bash.exe": "Git Bash",
  "wsl.exe": "WSL",
}

const isAbsoluteForPlatform = (value: string, platform: NodeJS.Platform): boolean =>
  Boolean(value) && !value.includes("\0") && (platform === "win32" ? win32.isAbsolute(value) : isAbsolute(value))

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined =>
  Object.entries(env).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]

export function resolveSystemDefaultShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (platform === "win32") return envValue(env, "ComSpec") || "cmd.exe"
  if (env.SHELL) return env.SHELL
  try { return userInfo().shell || null }
  catch { return null }
}

export async function assertExecutableShell(shellPath: string, platform: NodeJS.Platform = process.platform): Promise<void> {
  if (!isAbsoluteForPlatform(shellPath, platform)) {
    throw new Error("Default shell must be an absolute executable path or null")
  }
  let info
  try { info = await stat(shellPath) }
  catch { throw new Error(`Default shell does not exist: ${shellPath}`) }
  if (!info.isFile()) throw new Error(`Default shell must be an executable file: ${shellPath}`)
  try { await access(shellPath, platform === "win32" ? constants.F_OK : constants.X_OK) }
  catch { throw new Error(`Default shell is not executable: ${shellPath}`) }
}

export async function isExecutableShell(shellPath: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try { await assertExecutableShell(shellPath, platform); return true }
  catch { return false }
}

async function collectAvailable(
  candidates: readonly string[],
  platform: NodeJS.Platform,
  check: (path: string) => Promise<boolean>,
  labelOf: (path: string) => string,
): Promise<HostShellOption[]> {
  const seen = new Set<string>()
  const result: HostShellOption[] = []
  for (const candidate of candidates) {
    if (!isAbsoluteForPlatform(candidate, platform)) continue
    const dedupeKey = platform === "win32" ? candidate.toLowerCase() : candidate
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    if (await check(candidate)) result.push({ path: candidate, label: labelOf(candidate) })
  }
  return result
}

export async function discoverAvailableShells(options: {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  etcShellsPath?: string
  checkExecutable?: (path: string) => Promise<boolean>
} = {}): Promise<HostShellOption[]> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const check = options.checkExecutable ?? (path => isExecutableShell(path, platform))

  if (platform === "win32") {
    const systemRoot = envValue(env, "SystemRoot") ?? "C:\\Windows"
    const programFiles = envValue(env, "ProgramFiles") ?? "C:\\Program Files"
    const programFilesX86 = envValue(env, "ProgramFiles(x86)")
    const pathDirs = (envValue(env, "PATH") ?? "").split(";").filter(Boolean)
    const candidates = [
      ...pathDirs.map(dir => win32.join(dir, "pwsh.exe")),
      win32.join(programFiles, "PowerShell", "7", "pwsh.exe"),
      win32.join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      envValue(env, "ComSpec") ?? win32.join(systemRoot, "System32", "cmd.exe"),
      win32.join(programFiles, "Git", "bin", "bash.exe"),
      ...(programFilesX86 ? [win32.join(programFilesX86, "Git", "bin", "bash.exe")] : []),
      win32.join(systemRoot, "System32", "wsl.exe"),
    ]
    return collectAvailable(candidates, "win32", check, path => {
      const base = win32.basename(path)
      return `${WINDOWS_SHELL_NAMES[base.toLowerCase()] ?? base} (${path})`
    })
  }

  const etcShells: string[] = []
  try {
    const content = await readFile(options.etcShellsPath ?? "/etc/shells", "utf8")
    for (const rawLine of content.split(/\r?\n/u)) {
      const line = rawLine.trim()
      if (line && !line.startsWith("#")) etcShells.push(line)
    }
  } catch {
    // Missing or unreadable /etc/shells is non-fatal; fall back to well-known paths.
  }

  const systemDefault = resolveSystemDefaultShell(platform, env)
  const candidates = [
    ...(systemDefault ? [systemDefault] : []),
    ...etcShells,
    ...UNIX_COMMON_SHELLS,
  ]
  return collectAvailable(candidates, platform, check, path => `${basename(path)} (${path})`)
}
