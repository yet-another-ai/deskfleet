import { createClientContainer, type ClientContainerHandle } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import { DEFAULT_APPEARANCE_SETTINGS } from "@deskfleet/client/appearance"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { AppLocale } from "@deskfleet/client/i18n"
import type { CatalogWorkspace } from "@deskfleet/client/catalog"
import type { NotificationSettings } from "@deskfleet/client/settings"
import { applyHostSettingsPatch, defaultHostSettings } from "@deskfleet/protocol/host-settings"
import { AGENT_PROVIDER_TEMPLATES } from "@deskfleet/protocol/provider"
import { desktopPreview } from "./product-demo-media.ts"

const subscribe = () => () => {}
const unavailable = async (): Promise<never> => {
  throw new Error(host.locale === "ja-JP" ? "この操作には接続済みのマシンが必要です。" : host.locale === "zh-cmn-Hans-CN" ? "此操作需要已连接的机器。" : "This operation needs a connected machine.")
}
const providers = AGENT_PROVIDER_TEMPLATES.filter(template => template.id !== "acp").map(template => ({
  id: template.id as string, template: template.id, name: template.name, env: {},
}))
const workspaces: CatalogWorkspace[] = []
let keepAwake = { agent: false, remoteControl: false }
let autoDownloadUpdates = true
let pauseUpdatesOnMetered = true
let installUpdatesOnQuit = true
let hostSettings = defaultHostSettings()
const hostSettingsSnapshot = () => ({
  values: structuredClone(hostSettings),
  context: {
    defaultWorktreeRoot: "/workspace/.worktrees",
    systemDefaultShell: "/bin/zsh",
    availableShells: [
      { path: "/bin/zsh", label: "zsh (/bin/zsh)" },
      { path: "/bin/bash", label: "bash (/bin/bash)" },
    ],
  },
})
let notifications: NotificationSettings = { enabled: true, taskCompleted: true, taskNeedsInput: true }

/** Only sample data lives here. The website mounts the unmodified application UI. */
const host: DeskfleetDesktopApi = {
  platform: "linux",
  locale: "en-US",
  target: { id: "demo-machine", local: true },
  // Each embedded store owns its settings; this adapter never reads or writes browser storage.
  appearance: {
    get: async () => ({ ...DEFAULT_APPEARANCE_SETTINGS }),
    set: async settings => settings,
    onChanged: subscribe,
  },
  settings: {
    getHostSettings: async () => hostSettingsSnapshot(),
    patchHostSettings: async patch => {
      hostSettings = applyHostSettingsPatch(hostSettings, patch)
      return hostSettingsSnapshot()
    },
    chooseHostSettingDirectory: async () => null,
    get: async () => ({ enabled: true, status: "running" }),
    setLocalAgentEnabled: async enabled => ({ enabled, status: enabled ? "running" : "stopped" }),
    getLaunchAtStartup: async () => ({ available: false, enabled: false }),
    setLaunchAtStartup: async () => ({ available: false, enabled: false }),
    getKeepAwake: async () => ({ ...keepAwake }),
    setKeepAwake: async patch => (keepAwake = { agent: patch.agent ?? keepAwake.agent, remoteControl: patch.remoteControl ?? keepAwake.remoteControl }),
    getAutoDownloadUpdates: async () => ({ enabled: autoDownloadUpdates, pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
    setAutoDownloadUpdates: async enabled => ({ enabled: autoDownloadUpdates = enabled, pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
    setPauseUpdatesOnMetered: async enabled => ({ enabled: autoDownloadUpdates, pauseOnMetered: pauseUpdatesOnMetered = enabled, installOnQuit: installUpdatesOnQuit, installSource: "desktop_installer" }),
    setInstallUpdatesOnQuit: async enabled => ({ enabled: autoDownloadUpdates, pauseOnMetered: pauseUpdatesOnMetered, installOnQuit: installUpdatesOnQuit = enabled, installSource: "desktop_installer" }),
    getNotifications: async () => ({ ...notifications }),
    setNotifications: async settings => { notifications = { ...settings }; return { ...notifications } },
    onChanged: subscribe,
  },
  catalog: {
    list: async () => ({ teamId: "1", machineId: "1", machineName: "Studio Mac", workspaces, sessions: [], sessionIds: [] }),
    createWorkspace: async (name, directories) => {
      const id = String(900 + workspaces.length)
      const workspace = { id, name, worktrees: [{ id, workspaceId: id, directories }] }
      workspaces.push(workspace)
      return workspace
    },
    updateWorkspace: async (id, name, directories) => {
      const workspace = workspaces.find(workspace => workspace.id === id)
      if (!workspace) return unavailable()
      workspace.name = name
      workspace.worktrees[0]!.directories = directories
      return workspace
    },
    deleteWorkspace: async id => { const index = workspaces.findIndex(workspace => workspace.id === id); if (index >= 0) workspaces.splice(index, 1) },
    onChanged: subscribe,
  },
  filesystem: {
    listDirectories: async (path = "/workspace") => ({
      path, parentPath: path === "/" ? null : path.slice(0, path.lastIndexOf("/")) || "/", homePath: "/workspace", roots: [{ name: "/", path: "/" }],
      directories: (path === "/" ? ["workspace"] : path === "/workspace" ? ["website", "api"] : [])
        .map(name => ({ name, path: `${path === "/" ? "" : path}/${name}`, hidden: false })),
    }),
  },
  providers: {
    list: async () => ({ revision: "product-demo", shellEnvironmentDefault: true, templates: [...AGENT_PROVIDER_TEMPLATES], providers }),
    display: async () => ({ providers }),
    create: async provider => { const created = { ...provider, id: crypto.randomUUID() }; providers.push(created); return created },
    update: async (id, changes) => { const provider = providers.find(provider => provider.id === id); if (!provider) return unavailable(); Object.assign(provider, changes); return provider },
    remove: async id => { const index = providers.findIndex(provider => provider.id === id); if (index >= 0) providers.splice(index, 1) },
    test: async provider => ({ agentName: provider.name }),
    discoverWorkspaces: async () => ({ supported: true, candidates: [], warnings: [] }),
    discoverMcpServers: async () => ({ supported: true, candidates: [], warnings: [] }),
    probe: async provider => ({ status: "found", binaryPath: provider.binaryPath || `/usr/local/bin/${AGENT_PROVIDER_TEMPLATES.find(template => template.id === provider.template)!.defaultBinaryPath}`,
      auth: "unknown", installable: false, loginAvailable: false }),
    install: unavailable,
    login: unavailable,
    onChanged: subscribe,
  },
  agent: { offer: unavailable, candidate: async () => {}, close: async () => {}, onEvent: subscribe },
  terminal: {
    list: async () => [], dial: unavailable, hangup: async () => {}, onSessionEvent: subscribe,
    offer: unavailable, candidate: async () => {}, close: async () => {}, onEvent: subscribe,
  },
  desktop: desktopPreview,
}

let demoClientContainer: Promise<ClientContainerHandle> | undefined

export async function configureProductDemoHost(locale: AppLocale): Promise<void> {
  host.locale = locale
  if (!demoClientContainer) {
    demoClientContainer = (async () => {
      const handle = createClientContainer({ api: host })
      await handle.start()
      return handle
    })()
  }
  configureClient(host, await demoClientContainer)
}
