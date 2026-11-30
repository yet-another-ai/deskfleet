import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, expect, test, vi } from "vitest"

vi.mock("electron", () => ({
  app: { getPath: vi.fn() },
}))

import { app } from "electron"
import { desktopDaemonDirectory, desktopWorkspaceDirectory } from "./daemon-directory.ts"

const originalPlatform = process.platform

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", { value: platform, configurable: true })
}

function mockPaths(paths: { userData: string; appData: string }): void {
  vi.mocked(app.getPath).mockImplementation(name => {
    if (name === "userData") return paths.userData
    if (name === "appData") return paths.appData
    throw new Error(`Unexpected path lookup: ${name}`)
  })
}

afterEach(() => {
  setPlatform(originalPlatform)
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

test("desktopDaemonDirectory stays under Electron userData", () => {
  mockPaths({
    appData: "/Users/alice/Library/Application Support",
    userData: "/Users/alice/Library/Application Support/deskfleet",
  })
  expect(desktopDaemonDirectory()).toBe(join("/Users/alice/Library/Application Support/deskfleet", "daemon"))
})

test("default macOS profile places workspace data outside Application Support", () => {
  setPlatform("darwin")
  vi.stubEnv("XDG_DATA_HOME", "")
  mockPaths({
    appData: "/Users/alice/Library/Application Support",
    userData: "/Users/alice/Library/Application Support/deskfleet",
  })
  expect(desktopWorkspaceDirectory()).toBe(join(resolve(join(homedir(), ".local", "share")), "deskfleet", "daemon"))
})

test("default macOS and Linux profiles honor an absolute XDG_DATA_HOME and ignore relative values", () => {
  for (const platform of ["darwin", "linux"] as const) {
    setPlatform(platform)
    mockPaths({
      appData: "/home/alice/.config",
      userData: "/home/alice/.config/deskfleet-dev",
    })
    const customXdg = resolve("/var/tmp/deskfleet-xdg")
    vi.stubEnv("XDG_DATA_HOME", customXdg)
    expect(desktopWorkspaceDirectory()).toBe(join(customXdg, "deskfleet-dev", "daemon"))

    vi.stubEnv("XDG_DATA_HOME", "relative/data")
    expect(desktopWorkspaceDirectory()).toBe(join(resolve(join(homedir(), ".local", "share")), "deskfleet-dev", "daemon"))
  }
})

test("custom --user-data-dir profiles stay isolated under userData on macOS, Linux, and Windows", () => {
  for (const platform of ["darwin", "linux", "win32"] as const) {
    setPlatform(platform)
    const customUserData = resolve("/tmp/isolated-profile")
    mockPaths({
      appData: resolve("/Users/alice/Library/Application Support"),
      userData: customUserData,
    })
    expect(desktopWorkspaceDirectory()).toBe(join(customUserData, "daemon"))
  }
})
