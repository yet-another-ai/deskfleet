import { createClientContainer } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import { afterEach, vi } from "vitest"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { applyHostSettingsPatch, defaultHostSettings } from "@deskfleet/protocol/host-settings"
import { AGENT_PROVIDER_TEMPLATES } from "@deskfleet/protocol/provider"
import { loadProviderIcons } from "../services/provider-icons.ts"

if (document.compatMode !== "CSS1Compat") {
  Object.defineProperty(document, "compatMode", { value: "CSS1Compat", configurable: true })
}

const api: DeskfleetDesktopApi = {
  platform: "linux",
  locale: "en-US",
  application: {
    restart: async () => {},
    capturePage: async () => null,
  },
  providers: {
    list: async () => ({
      revision: "test-settings",
      shellEnvironmentDefault: true,
      templates: [...AGENT_PROVIDER_TEMPLATES],
      providers: [{ id: "codex", template: "codex", name: "Codex", env: {} }],
    }),
    discoverWorkspaces: async () => ({ supported: true, candidates: [], warnings: [] }),
    discoverMcpServers: async () => ({ supported: true, candidates: [], warnings: [] }),
    create: async () => { throw new Error("Daemon unavailable") },
    update: async () => { throw new Error("Daemon unavailable") },
    remove: async () => { throw new Error("Daemon unavailable") },
    test: async () => { throw new Error("Daemon unavailable") },
    probe: async () => ({ status: "missing", auth: "unknown", installable: true, loginAvailable: false }),
    install: async () => { throw new Error("Daemon unavailable") },
    login: async () => { throw new Error("Daemon unavailable") },
    onChanged: () => () => {},
  },
  agent: {
    offer: async () => { throw new Error("Daemon unavailable") },
    candidate: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  },
  files: {
    list: async () => { throw new Error("Daemon unavailable") },
    chooseLocalDirectory: async () => null,
    enqueue: async () => { throw new Error("Daemon unavailable") },
    transfers: async () => [],
    cancel: async () => { throw new Error("Daemon unavailable") },
    retry: async () => { throw new Error("Daemon unavailable") },
    onChanged: () => () => {},
    resolveResource: async () => { throw new Error("Daemon unavailable") },
    readResource: async () => { throw new Error("Daemon unavailable") },
    saveResource: async () => null,
    uploadAttachment: async () => { throw new Error("Daemon unavailable") },
  },
  settings: {
    get: async () => ({ enabled: true, status: "stopped" }),
    setLocalAgentEnabled: async (enabled) => ({ enabled, status: enabled ? "running" : "stopped" }),
    getLaunchAtStartup: async () => ({ available: false, enabled: false }),
    setLaunchAtStartup: async (enabled) => ({ available: true, enabled }),
    getKeepAwake: async () => ({ agent: false, remoteControl: false }),
    getPrivacyScreen: async () => ({ enabled: false }),
    getHostSettings: async () => ({
      values: defaultHostSettings(),
      context: {
        defaultWorktreeRoot: "/home/user/.deskfleet/worktrees",
        systemDefaultShell: "/bin/zsh",
        availableShells: [
          { path: "/bin/zsh", label: "zsh (/bin/zsh)" },
          { path: "/bin/bash", label: "bash (/bin/bash)" },
        ],
      },
    }),
    patchHostSettings: async (patch) => ({
      values: applyHostSettingsPatch(defaultHostSettings(), patch),
      context: {
        defaultWorktreeRoot: "/home/user/.deskfleet/worktrees",
        systemDefaultShell: "/bin/zsh",
        availableShells: [
          { path: "/bin/zsh", label: "zsh (/bin/zsh)" },
          { path: "/bin/bash", label: "bash (/bin/bash)" },
        ],
      },
    }),
    chooseHostSettingDirectory: async () => null,
    setKeepAwake: async (patch) => ({ agent: patch.agent ?? false, remoteControl: patch.remoteControl ?? false }),
    setPrivacyScreen: async (enabled) => ({ enabled }),
    getAutoDownloadUpdates: async () => ({ enabled: true, pauseOnMetered: true, installOnQuit: true, installSource: "desktop_installer" }),
    setAutoDownloadUpdates: async (enabled) => ({ enabled, pauseOnMetered: true, installOnQuit: true, installSource: "desktop_installer" }),
    setPauseUpdatesOnMetered: async (pauseOnMetered) => ({ enabled: true, pauseOnMetered, installOnQuit: true, installSource: "desktop_installer" }),
    setInstallUpdatesOnQuit: async (installOnQuit) => ({ enabled: true, pauseOnMetered: true, installOnQuit, installSource: "desktop_installer" }),
    getNotifications: async () => ({ enabled: true, taskCompleted: true, taskNeedsInput: true }),
    setNotifications: async (settings) => settings,
    onChanged: () => () => {},
  },
  catalog: {
    list: async () => { throw new Error("Daemon unavailable") },
    createWorkspace: async () => { throw new Error("Daemon unavailable") },
    updateWorkspace: async () => { throw new Error("Daemon unavailable") },
    deleteWorkspace: async () => { throw new Error("Daemon unavailable") },
    onChanged: () => () => {},
  },
  filesystem: {
    listDirectories: async () => { throw new Error("Daemon unavailable") },
  },
  terminal: {
    list: async () => [],
    dial: async () => { throw new Error("Daemon unavailable") },
    hangup: async () => {},
    onSessionEvent: () => () => {},
    offer: async () => { throw new Error("Daemon unavailable") },
    candidate: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  },
  desktop: {
    target: async () => ({ id: "local-daemon", name: "localhost", online: false, desktop: false }),
    capabilities: async () => ({ displays: [], audio: false }),
    daemonVersion: async () => { throw new Error("Daemon unavailable") },
    offer: async () => { throw new Error("Daemon unavailable") },
    candidate: async () => {},
    start: async () => {},
    close: async () => {},
    onEvent: () => () => {},
  },
}

const clientContainer = createClientContainer({ api, plugins: [] })
await clientContainer.start()
configureClient(api, clientContainer)
const { configureDefaultUiShell, createUiShellContainer } = await import("../core/container.ts")
// Empty plugins keep the ports/spring UI graph out of the shared setup module cache
// so vapor directive tests can mock Vue's complete runtime.
const uiShell = createUiShellContainer({ parent: clientContainer.container, plugins: [] })
await uiShell.start()
configureDefaultUiShell(uiShell)
// Avatars probe Gravatar with an image element. Default to a miss so unrelated tests keep initials.
vi.stubGlobal("Image", class {
  referrerPolicy = ""
  onload: (() => void) | null = null
  onerror: ((event?: unknown) => void) | null = null
  set src(_url: string) {
    queueMicrotask(() => this.onerror?.(new Event("error")))
  }
})
// Keep accidental renderer fetches local; avatars no longer use fetch for Gravatar.
vi.stubGlobal("fetch", vi.fn(async () => new Response("404 Not Found", { status: 404, headers: { "content-type": "text/html" } })))
// Happy DOM has no 2D canvas; @git-diff-view measures monospace text with it.
const canvasGetContext = HTMLCanvasElement.prototype.getContext
HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, contextId: string, ...args: unknown[]) {
  return canvasGetContext.call(this, contextId as "2d", ...args as []) ?? (contextId === "2d" ? {
    font: "", measureText: (text: string) => ({ width: String(text).length * 7 }),
  } : null)
} as typeof canvasGetContext
// Icon chunks are hundreds of SVG modules. Finish that import before a worker exits.
await loadProviderIcons()

afterEach(() => {
  document.body.innerHTML = ""
})
