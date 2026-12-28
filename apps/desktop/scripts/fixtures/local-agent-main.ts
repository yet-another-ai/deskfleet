import { app, BrowserWindow, net, powerSaveBlocker, protocol } from "electron"
import { createHash } from "node:crypto"
import { pathToFileURL } from "node:url"
import { startDaemon } from "@deskfleet/daemon"
import { createMachineFixture } from "../../../daemon/src/fixtures/machine-caller.ts"
import { configureAdapterHost } from "@deskfleet/daemon/adapters"
import { DaemonClient } from "@deskfleet/daemon/control-client"
import { readDaemonDiscovery } from "@deskfleet/daemon/control-discovery"
import { installSmokeMachine } from "./smoke-machine-client.ts"
import { createContainer, provide, start, stop } from "injeca"
import { attachMainRenderer, getMainIpc } from "../../src/main/core/ipc.ts"
import { desktopPreferencesCoreKey, keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, privacyScreenCoreKey, updatesCoreKey } from "../../src/main/core/keys.ts"
import { keepRunningInBackground } from "../../src/main/core/lifecycle.ts"
import { KeepAwakeController } from "../../src/main/core/keep-awake.ts"
import { PrivacyScreenController } from "../../src/main/core/privacy-screen.ts"
import { LocalAgentController } from "../../src/main/core/local-agent-controller.ts"
import { createLocalAgentRuntime } from "../../src/main/core/local-agent-runtime.ts"
import { DesktopPreferencesStore } from "../../src/main/core/preferences-store.ts"
import { createUpdateSettings } from "../../src/main/core/updates.ts"
import { provideSettings, publishLocalAgentState } from "../../src/main/core/settings.ts"
import { configureRendererPermissions, registerRendererScheme, resolveRendererResourcePath } from "../../src/main/core/renderer-protocol.ts"
import { BUNDLED_RENDERER_URL, RENDERER_SCHEME } from "../../src/shared/renderer-security.ts"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"

export interface LocalAgentSmokeContext {
  phase: "start" | "restart" | "disabled" | "external"
  rendererDirectory: string
  preloadPath: string
  /** The built app entry, which routes bundled ACP adapter arguments. */
  mainEntry: string
  profileDirectory: string
  daemonDirectory: string
  checkoutPath: string
  customCodex: string
  workspaceId?: string
  terminalId?: string
  providerId?: string
}

export interface LocalAgentSmokeResult {
  workspaceId?: string
  terminalId?: string
  stoppedTerminalId?: string
  providerId?: string
  daemonIdentity?: string
  /** Whether the hosted daemon kept serving after the last window closed. */
  survivedWindowClose?: boolean
}

// Executes inside the built Vapor renderer with the production preload bridge.
async function exerciseSettings(context: LocalAgentSmokeContext): Promise<LocalAgentSmokeResult> {
  const api = (window as unknown as { deskfleet: DeskfleetDesktopApi }).deskfleet
  function require(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message)
  }
  async function until(predicate: () => boolean | Promise<boolean>, description: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (!await predicate()) {
      if (Date.now() > deadline) throw new Error(`${description} timed out; renderer: ${document.body.innerText.slice(-3_000)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const toggle = () => document.querySelector<HTMLButtonElement>('main [role="switch"][aria-labelledby="local-agent-label"]')
  const keepAwakeAgentToggle = () => document.querySelector<HTMLButtonElement>('main [role="switch"][aria-labelledby="keep-awake-agent-label"]')
  const keepAwakeRemoteToggle = () => document.querySelector<HTMLButtonElement>('main [role="switch"][aria-labelledby="keep-awake-remote-control-label"]')
  const settingsButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')
  const addWorkspace = () => document.querySelector<HTMLButtonElement>('button[aria-label="Add workspace"]')
  const sidebarWorkspace = () => !!document.querySelector('aside .workspace-row button[aria-label="Local Agent smoke"]')
  // Settings replaces the sidebar, so sidebar checks happen after returning to the app.
  async function openSettings(): Promise<void> {
    settingsButton()!.click()
    await until(() => !!toggle() && !toggle()!.disabled && !!keepAwakeAgentToggle() && !keepAwakeAgentToggle()!.disabled && !!keepAwakeRemoteToggle() && !keepAwakeRemoteToggle()!.disabled, "Settings page")
  }
  async function leaveSettings(): Promise<void> {
    [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === "Back to app")!.click()
    await until(() => !!settingsButton(), "Return from Settings")
  }
  async function verifyNotifications(): Promise<void> {
    const link = [...document.querySelectorAll("nav a")].find(link => link.textContent?.trim() === "Notifications") as HTMLAnchorElement | undefined
    require(link, "Missing Notifications settings section")
    link.click()
    const switchFor = (key: string) => document.querySelector<HTMLButtonElement>(`[aria-labelledby="notifications-${key}-label"]`)!
    await until(() => !!switchFor("enabled") && !switchFor("enabled").disabled, "Notification preferences")
    if (context.phase === "start") {
      require(["enabled", "taskCompleted", "taskNeedsInput"].every(key => switchFor(key).getAttribute("aria-checked") === "true"), "Notifications must default on")
      switchFor("taskCompleted").click()
      await until(() => !switchFor("enabled").disabled && switchFor("taskCompleted").getAttribute("aria-checked") === "false", "Saved completion preference")
      switchFor("enabled").click()
      await until(() => !switchFor("enabled").disabled && switchFor("enabled").getAttribute("aria-checked") === "false", "Saved overall preference")
      require(switchFor("taskCompleted").disabled && switchFor("taskNeedsInput").disabled, "Overall preference must disable category switches")
    } else {
      require(switchFor("enabled").getAttribute("aria-checked") === "false", "Overall notification preference must survive restart")
      switchFor("enabled").click()
      await until(() => !switchFor("taskCompleted").disabled, "Re-enabled notifications")
    }
    const saved = await api.settings.getNotifications()
    require(saved.enabled === (context.phase !== "start") && !saved.taskCompleted && saved.taskNeedsInput, "Notification choices must persist independently")
    await leaveSettings()
    await openSettings()
  }
  async function verifyDeniedPermission(): Promise<void> {
    await until(() => !!document.querySelector('[data-screen-capture-permission="denied"]'), "Screen permission denial")
    await until(() => !!document.querySelector('[data-accessibility-permission="denied"]'), "Accessibility permission denial")
    const state = await api.settings.get()
    require(state.status === "running" && state.screenCapturePermission?.status === "denied" && state.accessibilityPermission?.status === "denied", "Denied desktop permissions must leave the Agent running")
    require([...document.querySelectorAll('main [role="status"]')].some(element => element.textContent?.trim() === "Running"), "Settings must show Running while screen access is denied")
    require(document.querySelector('[data-screen-capture-permission="denied"]')!.getAttribute("role") === "alert", "Denied permission must be visible in Settings")
    require(document.querySelector('[data-desktop-permissions] [data-accessibility-permission="denied"]')!.getAttribute("role") === "alert", "Accessibility denial must appear with screen permission in Settings")
  }
  function button(text: string, root: ParentNode = document): HTMLButtonElement {
    const element = [...root.querySelectorAll("button")].find(button => button.textContent?.trim() === text)
    require(element, `Missing ${text} button`)
    return element
  }
  function input(selector: string, value: string): void {
    const element = document.querySelector<HTMLInputElement>(selector)
    require(element, `Missing ${selector} input`)
    element.value = value
    element.dispatchEvent(new Event("input", { bubbles: true }))
  }
  async function openProviders(): Promise<void> {
    const link = [...document.querySelectorAll("nav a")].find(link => link.textContent?.trim() === "Agents") as HTMLAnchorElement | undefined
    require(link, "Missing Agents settings section")
    link.click()
    await until(() => [...document.querySelectorAll("button")].some(button => button.textContent?.trim() === "Add provider" && !button.disabled), "Provider settings")
  }
  async function addProvider(template = "codex"): Promise<HTMLElement> {
    button("Add provider").click()
    await until(() => !!document.querySelector(`[data-provider-template-choice="${template}"]`), "Provider templates")
    document.querySelector<HTMLButtonElement>(`[data-provider-template-choice="${template}"]`)!.click()
    await until(() => !!document.querySelector('[role=dialog][data-state=open] input[name="provider-name"]'), "Add provider dialog")
    return document.querySelector<HTMLElement>("[role=dialog][data-state=open]")!
  }
  async function saveProvider(dialog: HTMLElement): Promise<void> {
    dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    await until(() => !document.querySelector("[role=dialog][data-state=open]")
      || !!document.querySelector("[data-provider-workspace-import]"), "Saved provider")
    document.querySelector<HTMLButtonElement>("[data-workspace-import-close]")?.click()
    await until(() => !document.querySelector("[role=dialog][data-state=open]"), "Skipped optional workspace import")
  }
  async function settledBinaryPath(dialog: HTMLElement, fallback: string): Promise<string | undefined> {
    // Let the last input update start its probe before inspecting the rendered status.
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    await until(() => !!dialog.querySelector("[data-provider-status]")
      && !dialog.querySelector<HTMLButtonElement>("[data-provider-probe]")?.disabled, "Provider executable discovery")
    const field = dialog.querySelector<HTMLInputElement>('[name="provider-binary"]')!
    require(field.value === "", "New provider paths must remain implicit until edited")
    const status = dialog.querySelector<HTMLElement>("[data-provider-status]")!
    require(status.dataset.providerStatus !== "error", "Provider executable discovery failed")
    const discovered = status.dataset.providerStatus === "found" ? status.querySelector("[title]")?.getAttribute("title") : undefined
    require(field.placeholder === (discovered || fallback), "Provider placeholder must match its discovered executable or default")
    return field.placeholder === fallback ? undefined : field.placeholder
  }
  async function chooseProviderIcon(dialog: HTMLElement, icon: string): Promise<void> {
    const trigger = dialog.querySelector<HTMLButtonElement>("button[aria-expanded]")
    require(trigger?.getAttribute("aria-label")?.startsWith("Icon:"), "Missing provider icon picker")
    require(trigger, "Missing provider icon picker trigger")
    trigger.click()
    await until(() => trigger.getAttribute("aria-expanded") === "true" && !!document.querySelector('[name="provider-icon-search"]'), "Provider icon choices")
    input('[name="provider-icon-search"]', icon)
    await until(() => !!document.querySelector(`[data-provider-icon-choice="${icon}"]`) && [...document.querySelectorAll("[data-provider-icon-choice]")].every(choice => choice.getAttribute("data-provider-icon-choice")!.includes(icon)), "Filtered provider icon")
    document.querySelector<HTMLButtonElement>(`[data-provider-icon-choice="${icon}"]`)!.click()
    await until(() => trigger.getAttribute("aria-expanded") === "false" && !!trigger.querySelector(`[data-provider-icon="${icon}"]`), "Selected provider icon")
  }
  async function providerAction(id: string, action: string): Promise<void> {
    const row = document.querySelector(`[data-provider-id="${id}"]`)
    require(row, "Provider was not rendered")
    const trigger = row.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')!
    const menu = () => document.getElementById(trigger.getAttribute("aria-controls") ?? "")
    trigger.click()
    await until(() => menu()?.getAttribute("data-state") === "open", "Provider actions")
    button(action, menu()!).click()
    await until(() => !!document.querySelector("[role=dialog][data-state=open]"), `${action} dialog`)
  }
  async function removeProvider(id: string): Promise<void> {
    await providerAction(id, "Remove provider")
    button("Remove provider", document.querySelector("[role=dialog][data-state=open]")!).click()
    await until(() => !document.querySelector("[role=dialog][data-state=open]") && !document.querySelector(`[data-provider-id="${id}"]`), "Removed provider")
    require(!(await api.providers.list()).providers.some(provider => provider.id === id), "Provider removal was not persisted")
  }
  async function exerciseProviders(): Promise<string> {
    await openProviders()
    let dialog = await addProvider()
    require(dialog.querySelector("[data-provider-template]")?.textContent?.includes("Codex"), "New providers must offer the Codex template")
    input('[name="provider-name"]', "Work Codex")
    await chooseProviderIcon(dialog, "deepseek")
    dialog.querySelector<HTMLElement>("[data-provider-advanced] > button")!.click()
    button("Add variable", dialog).click()
    await until(() => !!dialog.querySelector("[data-environment-row]"), "Environment row")
    input('[data-environment-row] input:first-child', "DESKFLEET_SMOKE_PROFILE")
    input('[data-environment-row] input:nth-child(2)', "work")
    const codexBinaryPath = await settledBinaryPath(dialog, "codex")
    await saveProvider(dialog)
    const created = (await api.providers.list()).providers.find(provider => provider.name === "Work Codex")
    require(created?.template === "codex" && created.icon === "deepseek" && created.binaryPath === codexBinaryPath && created.env.DESKFLEET_SMOKE_PROFILE === "work", "Provider creation did not retain its template, icon, resolved path, and environment")
    require(document.querySelector(`[data-provider-id="${created.id}"] [data-provider-icon="deepseek"]`), "Created provider did not display its selected icon")
    await providerAction(created.id, "Edit provider")
    dialog = document.querySelector<HTMLElement>("[role=dialog][data-state=open]")!
    require(dialog.querySelector("[data-provider-template]")?.textContent?.includes("Codex") && !dialog.querySelector("[data-provider-template-choice]"), "Existing provider templates must not be editable")
    await chooseProviderIcon(dialog, "claude")
    input('[name="provider-name"]', "Work Codex updated")
    input('[name="provider-binary"]', context.customCodex)
    // The bundled Codex adapter starts in Electron's Node mode and surfaces the CLI's error.
    dialog.querySelector<HTMLButtonElement>("[data-provider-test]")!.click()
    await until(() => !!dialog.querySelector('[data-provider-test-result][role="alert"]'), "Failed provider test")
    // The underlying provider error can appear in the expanded details.
    dialog.querySelector<HTMLButtonElement>("[data-provider-test-details-toggle]")?.click()
    await until(() => dialog.querySelector('[data-provider-test-result][role="alert"]')?.textContent?.includes("custom-codex rejected the provider test") ?? false, "Provider test error details")
    require((await api.providers.list()).providers.find(provider => provider.id === created.id)?.binaryPath === codexBinaryPath, "Testing a provider must not save its settings")
    input('[data-environment-row] input:nth-child(2)', "updated")
    await saveProvider(dialog)
    const edited = (await api.providers.list()).providers.find(provider => provider.id === created.id)
    require(edited?.template === "codex" && edited.icon === "claude" && edited.name === "Work Codex updated" && edited.binaryPath === context.customCodex && edited.env.DESKFLEET_SMOKE_PROFILE === "updated", "Provider edits were not persisted")
    require(document.querySelector(`[data-provider-id="${created.id}"] [data-provider-icon="claude"]`), "Edited provider did not display its updated icon")
    dialog = await addProvider("cursor")
    await until(() => dialog.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon") === "cursor"
      && (dialog.textContent?.includes("Cursor") ?? false), "Cursor template defaults")
    input('[name="provider-name"]', "Temporary Cursor")
    const cursorBinaryPath = await settledBinaryPath(dialog, "agent")
    await saveProvider(dialog)
    const cursorProvider = (await api.providers.list()).providers.find(provider => provider.name === "Temporary Cursor")
    require(cursorProvider?.template === "cursor" && cursorProvider.binaryPath === cursorBinaryPath, "Cursor provider template and resolved path were not saved")
    require(document.querySelector(`[data-provider-id="${cursorProvider.id}"] [data-provider-icon="cursor"]`), "Cursor provider did not display its template icon")
    await removeProvider(cursorProvider.id)
    dialog = await addProvider("grok")
    await until(() => dialog.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon") === "grok"
      && (dialog.textContent?.includes("Grok") ?? false), "Grok template defaults")
    input('[name="provider-name"]', "Temporary Grok")
    const grokBinaryPath = await settledBinaryPath(dialog, "grok")
    await saveProvider(dialog)
    const grokProvider = (await api.providers.list()).providers.find(provider => provider.name === "Temporary Grok")
    require(grokProvider?.template === "grok" && grokProvider.binaryPath === grokBinaryPath, "Grok provider template and resolved path were not saved")
    require(document.querySelector(`[data-provider-id="${grokProvider.id}"] [data-provider-icon="grok"]`), "Grok provider did not display its template icon")
    await removeProvider(grokProvider.id)
    dialog = await addProvider("acp")
    input('[name="provider-name"]', "Temporary ACP")
    const acpBinaryPath = await settledBinaryPath(dialog, "acp-agent")
    await saveProvider(dialog)
    const temporary = (await api.providers.list()).providers.find(provider => provider.name === "Temporary ACP")
    require(temporary?.template === "acp" && temporary.binaryPath === acpBinaryPath, "ACP provider template and resolved path were not saved")
    await removeProvider(temporary.id)
    return created.id
  }
  async function change(enabled: boolean): Promise<void> {
    await openSettings()
    require(toggle()!.getAttribute("aria-checked") === String(!enabled), "Switch preference did not match the previous state")
    toggle()!.click()
    await until(async () => {
      const state = await api.settings.get()
      if (state.status === "error") throw new Error(state.error ?? "Local Agent failed")
      return state.enabled === enabled && state.status === (enabled ? "running" : "stopped")
    }, enabled ? "Agent restart" : "Agent stop")
    await until(() => toggle()?.getAttribute("aria-checked") === String(enabled) && !toggle()!.disabled, "Saved Agent preference")
    const savedKeepAwake = await api.settings.getKeepAwake()
    require(savedKeepAwake.agent === (context.phase === "start") && savedKeepAwake.remoteControl === (context.phase === "start"), "Changing the local Agent must preserve Keep Awake")
    if (enabled) await verifyDeniedPermission()
    await leaveSettings()
    await until(() => enabled ? !!addWorkspace() && addWorkspace()!.getAttribute("aria-disabled") !== "true" : document.querySelector("aside")!.textContent!.includes("Offline"), "Catalog lifecycle refresh")
  }

  await until(() => !!document.querySelector("main h1") && !!settingsButton(), "Initial renderer route")
  const initial = await api.settings.get()
  if (context.phase === "disabled") {
    require(!initial.enabled && initial.status === "stopped", "Disabled startup must leave the Agent stopped")
    await openSettings()
    require(toggle()!.getAttribute("aria-checked") === "false", "Persisted disabled preference was not rendered")
    await leaveSettings()
    await until(() => document.querySelector("aside")!.textContent!.includes("Offline"), "Disabled machine status")
    require(!(await api.desktop.target()).online, "Disabled startup unexpectedly connected to a daemon")
    return {}
  }
  if (context.phase === "external") {
    require(!initial.enabled && initial.status === "running", "A separately running daemon must be reused even with hosting disabled")
    await until(sidebarWorkspace, "External daemon catalog")
    return {}
  }
  require(initial.enabled && initial.status === "running", "Default local Agent must be running")
  await until(() => !!addWorkspace() && addWorkspace()!.getAttribute("aria-disabled") !== "true", "Initial catalog connection")
  await openSettings()
  await verifyDeniedPermission()
  await verifyNotifications()
  const keepAwakeEnabled = context.phase === "start"
  require(keepAwakeAgentToggle()!.getAttribute("aria-checked") === String(!keepAwakeEnabled), "Keep Awake (Agent) must default off and restore the saved preference on restart")
  require(keepAwakeRemoteToggle()!.getAttribute("aria-checked") === String(!keepAwakeEnabled), "Keep Awake (remote control) must default off and restore the saved preference on restart")
  keepAwakeAgentToggle()!.click()
  await until(() => keepAwakeAgentToggle()?.getAttribute("aria-checked") === String(keepAwakeEnabled) && !keepAwakeAgentToggle()!.disabled, "Saved Keep Awake (Agent) preference")
  keepAwakeRemoteToggle()!.click()
  await until(() => keepAwakeRemoteToggle()?.getAttribute("aria-checked") === String(keepAwakeEnabled) && !keepAwakeRemoteToggle()!.disabled, "Saved Keep Awake (remote control) preference")
  const updatedKeepAwake = await api.settings.getKeepAwake()
  require(updatedKeepAwake.agent === keepAwakeEnabled && updatedKeepAwake.remoteControl === keepAwakeEnabled, "Keep Awake did not update through Settings")
  let providerId: string | undefined
  if (context.phase === "start") providerId = await exerciseProviders()
  else {
    await openProviders()
    const provider = (await api.providers.list()).providers.find(provider => provider.id === context.providerId)
    require(provider?.name === "Work Codex updated" && provider.template === "codex" && provider.icon === "claude" && provider.binaryPath === context.customCodex && provider.env.DESKFLEET_SMOKE_PROFILE === "updated", "Provider configuration did not survive the app restart")
    require(document.querySelector(`[data-provider-id="${provider.id}"]`)?.textContent?.includes("Work Codex updated"), "Restored provider was not rendered")
    require(document.querySelector(`[data-provider-id="${provider.id}"] [data-provider-icon="claude"]`), "Restored provider icon was not rendered")
    await removeProvider(provider.id)
    providerId = provider.id
  }
  await leaveSettings()
  if (context.phase === "restart") {
    const workspace = (await api.catalog.list()).workspaces.find(value => value.id === context.workspaceId)
    require(workspace?.worktrees[0]?.directories[0]?.path === context.checkoutPath, "Workspace was not preserved after the app quit")
    const terminal = (await api.terminal.list()).find(value => value.id === context.terminalId)
    require(terminal?.status === "interrupted" && terminal.cwd === context.checkoutPath, "Quitting the app must stop its shells while preserving their history")
    await until(sidebarWorkspace, "Restored catalog sidebar")
    await change(false)
    return { workspaceId: workspace.id, terminalId: terminal.id, providerId }
  }

  require((await api.catalog.list()).workspaces.length === 0, "The isolated catalog must start empty")
  const workspace = await api.catalog.createWorkspace("Local Agent smoke", [{ path: context.checkoutPath }])
  await until(sidebarWorkspace, "Created catalog sidebar")
  const stoppedTerminal = await api.terminal.dial({ mode: "create", terminalId: crypto.randomUUID(), cwd: context.checkoutPath, cols: 80, rows: 24 })
  require(stoppedTerminal.status === "running", "Native terminal did not start")
  await change(false)
  await change(true)
  await until(sidebarWorkspace, "Catalog refresh after restart")
  const restored = (await api.catalog.list()).workspaces.find(value => value.id === workspace.id)
  require(restored?.worktrees[0]?.directories[0]?.path === context.checkoutPath, "Workspace did not survive daemon restart")
  const interrupted = (await api.terminal.list()).find(value => value.id === stoppedTerminal.id)
  require(interrupted?.status === "interrupted", "Turning the local Agent off must stop its terminal process while preserving history")
  const survivor = await api.terminal.dial({ mode: "create", terminalId: crypto.randomUUID(), cwd: context.checkoutPath, cols: 80, rows: 24 })
  require(survivor.status === "running", "Native terminal did not start after restart")
  return { workspaceId: workspace.id, terminalId: survivor.id, stoppedTerminalId: stoppedTerminal.id, providerId }
}

const argument = process.argv.find(value => value.startsWith("--local-agent-smoke-context="))
if (!argument) throw new Error("Missing local Agent smoke context")
const context = JSON.parse(argument.slice("--local-agent-smoke-context=".length)) as LocalAgentSmokeContext
// Start adapters as the packaged app does: this executable in Node mode, routed by the real entry.
configureAdapterHost({ command: process.execPath, args: [context.mainEntry], env: { ELECTRON_RUN_AS_NODE: "1" } })
app.setPath("userData", context.profileDirectory)
app.setPath("sessionData", context.profileDirectory)
registerRendererScheme()
keepRunningInBackground(app, () => {})

void app.whenReady().then(async () => {
  let hosted: Awaited<ReturnType<typeof startDaemon>> | undefined
  const preferences = new DesktopPreferencesStore(app.getPath("userData"))
  preferences.migrateLegacy()
  const controller = new LocalAgentController(
    preferences,
    // Automated smoke runs must never display operating-system permission prompts.
    createLocalAgentRuntime({
      directory: context.daemonDirectory,
      async start(controlDirectory) {
        hosted = await startDaemon(0, {
          controlDirectory, requestScreenCaptureAccess: async () => false,
          requestAccessibilityAccess: async () => false, requestFullDiskAccess: async () => null,
        })
        return hosted
      },
    }),
    state => publishLocalAgentState(state, getMainIpc()),
  )
  let blockerId: number | undefined
  const keepAwake = new KeepAwakeController(preferences, {
    start(type) {
      if (type !== "prevent-display-sleep") throw new Error("Keep Awake must prevent both system and display idle sleep")
      blockerId = powerSaveBlocker.start(type)
      return blockerId
    },
    stop(id) { return powerSaveBlocker.stop(id) },
  })
  installSmokeMachine(context.phase === "external" ? undefined : async (emit, disconnected) => {
    let machine: ReturnType<typeof createMachineFixture> | undefined
    const monitor = await DaemonClient.connect(() => {}, () => {
      void machine?.close()
      disconnected()
    }, context.daemonDirectory)
    if (monitor.closed) throw new Error("Local Agent disconnected during discovery")
    machine = createMachineFixture(hosted!, emit)
    return { info: monitor.info, call: machine.dispatch, close: () => monitor.close() }
  })
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  provide(container, desktopPreferencesCoreKey, () => preferences)
  provide(container, localAgentCoreKey, () => controller)
  provide(container, keepAwakeCoreKey, () => keepAwake)
  provide(container, privacyScreenCoreKey, () => new PrivacyScreenController(preferences))
  provide(container, updatesCoreKey, () => ({
    controller: {} as never,
    settings: createUpdateSettings(preferences),
  }))
  provideSettings(container, { daemonDirectory: context.daemonDirectory })
  await start(container)
  // Quitting the app closes the daemon it hosts, as client.ts does on will-quit.
  const exit = () => { void Promise.all([stop(container), controller.close()]).finally(() => { void keepAwake.close().finally(() => app.exit(0)) }) }
  process.on("message", (message: { close?: boolean }) => { if (message.close) exit() })
  process.on("disconnect", exit)
  await keepAwake.get()
  if (context.phase === "restart" && (blockerId === undefined || !powerSaveBlocker.isStarted(blockerId))) {
    throw new Error("The saved Keep Awake preference must start its sleep blocker before opening a window")
  }
  const initialized = await controller.initialize()
  if (initialized.status === "error") throw new Error(initialized.error)
  const identity = async () => createHash("sha256").update(JSON.stringify(await readDaemonDiscovery(context.daemonDirectory))).digest("hex")
  // These phases end with the hosted daemon switched off, so read its identity first.
  const reusedIdentity = context.phase === "restart" || context.phase === "external" ? await identity() : undefined
  configureRendererPermissions()
  protocol.handle(RENDERER_SCHEME, async request => {
    if (request.method !== "GET") return new Response(null, { status: 405 })
    const path = resolveRendererResourcePath(request.url, context.rendererDirectory)
    return path ? net.fetch(pathToFileURL(path).toString()) : new Response(null, { status: 400 })
  })
  const window = new BrowserWindow({
    show: false, width: 1200, height: 800,
    webPreferences: {
      preload: context.preloadPath, sandbox: true, contextIsolation: true,
      nodeIntegration: false, backgroundThrottling: false,
      additionalArguments: ["--deskfleet-locale=en-US"],
    },
  })
  attachMainRenderer(window)
  window.webContents.on("render-process-gone", (_event, details) => process.send?.({ error: `Renderer exited: ${details.reason}` }))
  await window.loadURL(BUNDLED_RENDERER_URL)
  const result = await window.webContents.executeJavaScript(`(${exerciseSettings.toString()})(${JSON.stringify(context)})`) as LocalAgentSmokeResult
  if (context.phase !== "disabled") result.daemonIdentity = reusedIdentity ?? await identity()
  if (context.phase === "start") {
    // Closing every window leaves the app, and the daemon it hosts, running.
    window.destroy()
    result.survivedWindowClose = (await hosted!.registrations.current.catalog.snapshot()).workspaces.some(value => value.id === result.workspaceId)
  }
  if ((blockerId !== undefined && powerSaveBlocker.isStarted(blockerId)) !== (context.phase === "start")) {
    throw new Error("Keep Awake must preserve its blocker after window close and release it when disabled")
  }
  process.send?.({ result })
}).catch(error => {
  if (process.send) process.send({ error: String(error) }, () => app.exit(1))
  else app.exit(1)
})
