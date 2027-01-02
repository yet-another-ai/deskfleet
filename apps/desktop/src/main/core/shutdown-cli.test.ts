import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, test } from "vitest"
import {
  defaultDesktopDaemonDirectory,
  extractDesktopShutdownArgs,
  runDesktopShutdownCli,
} from "./shutdown-cli.ts"

test("defaultDesktopDaemonDirectory resolves Electron userData daemon directories per OS", () => {
  expect(defaultDesktopDaemonDirectory("darwin", {}, "/Users/alice")).toBe(join("/Users/alice", "Library", "Application Support", "deskfleet", "daemon"))
  expect(defaultDesktopDaemonDirectory("linux", {}, "/home/alice")).toBe(join("/home/alice", ".config", "deskfleet", "daemon"))
  expect(defaultDesktopDaemonDirectory("linux", { XDG_CONFIG_HOME: "/var/xdg" }, "/home/alice")).toBe(join("/var/xdg", "deskfleet", "daemon"))
  expect(defaultDesktopDaemonDirectory("win32", {}, "/Users/alice")).toBe(join("/Users/alice", "AppData", "Roaming", "deskfleet", "daemon"))
})

test("extractDesktopShutdownArgs matches packaged, run-as-node, unpackaged, and --user-data-dir forms", () => {
  expect(extractDesktopShutdownArgs(["/bin/deskfleet", "shutdown", "--auto-continue"], { runAsNode: false, defaultApp: false })).toEqual(["--auto-continue"])
  expect(extractDesktopShutdownArgs(["/bin/deskfleet", "--user-data-dir=/tmp/p", "shutdown", "--wait"], { runAsNode: false, defaultApp: false })).toEqual(["--user-data-dir=/tmp/p", "--wait"])
  expect(extractDesktopShutdownArgs(["/bin/deskfleet", "--user-data-dir", "/tmp/p", "shutdown", "--if-running"], { runAsNode: false, defaultApp: false })).toEqual(["--user-data-dir", "/tmp/p", "--if-running"])
  expect(extractDesktopShutdownArgs(["/bin/deskfleet", "/app.asar/out/main/index.js", "shutdown", "--wait"], { runAsNode: true, defaultApp: false })).toEqual(["--wait"])
  expect(extractDesktopShutdownArgs(["electron", "apps/desktop", "shutdown", "--help"], { runAsNode: false, defaultApp: true })).toEqual(["--help"])
  expect(extractDesktopShutdownArgs(["/bin/deskfleet", "--share", "/tmp/file"], { runAsNode: false, defaultApp: false })).toBeNull()
})

test("runDesktopShutdownCli handles --help, --user-data-dir, and exit codes", async () => {
  const help: string[] = []
  expect(await runDesktopShutdownCli(["--help"], { log: line => help.push(line) })).toBe(0)
  expect(help.join("\n")).toContain("--user-data-dir")

  const profile = await mkdtemp(join(tmpdir(), "deskfleet-desktop-cli-"))
  try {
    expect(await runDesktopShutdownCli(["--user-data-dir", profile, "--if-running"])).toBe(0)
    const errors: string[] = []
    expect(await runDesktopShutdownCli(["--user-data-dir", profile], { errorLog: line => errors.push(line) })).toBe(1)
    expect(errors).toEqual(["No running DeskFleet daemon found"])
  } finally {
    await rm(profile, { recursive: true, force: true })
  }
})
