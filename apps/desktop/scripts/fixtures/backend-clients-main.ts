import { app, BrowserWindow, net, powerSaveBlocker, protocol } from "electron"
import { openLocalNetworkSettings, requestLocalNetworkAccess } from "@deskfleet/native"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createContainer, provide, start, stop, type Container } from "injeca"
import { provideCentralAccount } from "../../src/main/core/central-account.ts"
import { provideLocalChannels } from "../../src/main/core/local-channels.ts"
import { provideMuxChannels } from "../../src/main/core/mux-channels.ts"
import { nativeMuxPeer } from "../../src/main/core/mux-peer.ts"
import { attachMainRenderer, getMainIpc } from "../../src/main/core/ipc.ts"
import { keepAwakeCoreKey, localAgentCoreKey, mainIpcCoreKey, notificationSettingsCoreKey, privacyScreenCoreKey } from "../../src/main/core/keys.ts"
import { provideSettings, publishLocalAgentState } from "../../src/main/core/settings.ts"
import { LocalAgentController } from "../../src/main/core/local-agent-controller.ts"
import { OnboardingController } from "../../src/main/core/onboarding-controller.ts"
import { provideOnboarding } from "../../src/main/core/onboarding.ts"
import { KeepAwakeController } from "../../src/main/core/keep-awake.ts"
import { PrivacyScreenController } from "../../src/main/core/privacy-screen.ts"
import { NotificationSettingsController } from "../../src/main/core/notification-settings.ts"
import { createLocalAgentRuntime } from "../../src/main/core/local-agent-runtime.ts"
import { configureRendererPermissions, registerRendererScheme, resolveRendererResourcePath } from "../../src/main/core/renderer-protocol.ts"
import { BUNDLED_RENDERER_URL, RENDERER_SCHEME } from "../../src/shared/renderer-security.ts"

const accountMenuSelector = "[data-account-menu] button"

export interface BackendClientsContext {
  mode: "web" | "electron"
  backend: string
  webUrl: string
  credentials: { email: string; password: string }
  rendererDirectory: string
  preloadPath: string
  daemonDirectory: string
  profileDirectory: string
  machines: string[]
  sessionId: string
  forceRelay: boolean
  teamId: string
  localProbePath: string
}

/** Operates the shipped shared Vue UI; no application APIs or stores are replaced. */
async function exercise(context: BackendClientsContext, offline = false): Promise<{ mode: string; offline: boolean }> {
  function require(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message) }
  async function until(predicate: () => boolean, description: string): Promise<void> {
    const deadline = Date.now() + 30_000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`${description} timed out: ${document.body.innerText.slice(-4_000)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  function findButton(label: string, root: ParentNode = document): HTMLButtonElement | undefined {
    return [...root.querySelectorAll("button")].find(value => value.textContent?.trim() === label || value.getAttribute("aria-label") === label)
  }
  function button(label: string, root: ParentNode = document): HTMLButtonElement {
    const element = findButton(label, root)
    require(element, `Missing ${label} button: ${root instanceof Element ? root.outerHTML : document.body.innerText}`); return element
  }
  async function openSessionAction(label: string): Promise<HTMLButtonElement> {
    await until(() => {
      const trigger = findButton("Session actions")
      return !!trigger && !trigger.disabled && trigger.getAttribute("aria-disabled") !== "true"
    }, `${label} action enabled`)
    button("Session actions").click()
    let action: HTMLButtonElement | undefined
    await until(() => {
      const menu = document.querySelector('[role="menu"]')
      action = menu ? findButton(label, menu) : undefined
      return !!action && !action.disabled && action.getAttribute("aria-disabled") !== "true"
    }, `${label} menu item`)
    return action!
  }
  async function confirmSessionAction(label: string): Promise<void> {
    let confirmation: HTMLButtonElement | undefined
    await until(() => {
      const dialog = document.querySelector("[role=dialog][data-state=open]")
      confirmation = dialog ? findButton(label, dialog) : undefined
      return !!confirmation
    }, `${label} confirmation`)
    confirmation!.click()
  }
  // Every machine has a section; expanding it loads its catalog without switching the session.
  const machineTree = (index: number) => document.querySelector<HTMLElement>(`aside section[data-machine-id="${context.machines[index]}"]`)
  const machineToggle = (index: number) => machineTree(index)?.querySelector<HTMLButtonElement>('[data-sidebar-reorder-group="machines"] > button[aria-expanded]')
  const chatTab = () => document.querySelector<HTMLElement>('[data-window-tab-id="chat"]')
  async function session(index: number): Promise<void> {
    const guard = (window as unknown as { __deskfleetRtcGuard: { blocked: boolean } }).__deskfleetRtcGuard
    guard.blocked = context.mode === "electron" && index === 0
    // Remote smoke intermittently times out here before any machine section
    // appears. Keep the 30s deadline; dump selector state so the next failure
    // distinguishes a blank page from a late catalog.
    {
      const deadline = Date.now() + 30_000
      while (!machineTree(index)) {
        if (Date.now() > deadline) {
          const trees = [...document.querySelectorAll("aside section[data-machine-id]")].map(node => node.getAttribute("data-machine-id"))
          throw new Error(`team machines timed out (want=${context.machines[index]}; trees=${trees.join(",") || "none"}): ${document.body.innerText.slice(-4_000)}`)
        }
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    const toggle = machineToggle(index)
    require(toggle, `Missing machine ${index} expansion control`)
    if (toggle.getAttribute("aria-expanded") === "false") toggle.click()
    const link = () => [...(machineTree(index)?.querySelectorAll<HTMLAnchorElement>(`a[href^="#/sessions/${context.sessionId}?"]`) ?? [])].find(anchor => {
      const query = new URLSearchParams(anchor.getAttribute("href")?.split("?", 2)[1])
      return query.get("machine") === context.machines[index] && query.get("team") === context.teamId
    })
    {
      const deadline = Date.now() + 30_000
      while (!link()) {
        if (Date.now() > deadline) {
          const expanded = machineToggle(index)?.getAttribute("aria-expanded") ?? "missing"
          const hrefs = [...(machineTree(index)?.querySelectorAll("a[href]") ?? [])].map(node => node.getAttribute("href"))
          throw new Error(`machine session link timed out (machine=${context.machines[index]}; session=${context.sessionId}; expanded=${expanded}; hrefs=${hrefs.join(",") || "none"}): ${document.body.innerText.slice(-4_000)}`)
        }
        const again = machineToggle(index)
        if (again?.getAttribute("aria-expanded") === "false") again.click()
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }
    link()!.click()
    await until(() => !!chatTab()?.textContent?.includes(`Machine ${index} conversation`), "session route")
  }
  if (context.mode === "web") require(!("__deskfleetIpc" in window), "Web must not receive an Electron preload")
  else require("__deskfleetIpc" in window, "Electron must receive the IPC bridge preload")
  if (offline) {
    await until(() => machineTree(0)?.textContent?.includes("Offline") === true, "offline machine presence")
    await session(1)
    await session(0)
    await until(() => !!document.querySelector("main")?.textContent?.includes(`Prompt from ${context.mode}`), "offline synchronized history")
    require(!document.querySelector<HTMLButtonElement>('button[aria-label="Send"]') || document.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!.disabled, "Offline history must disable live input")
    return { mode: context.mode, offline: true }
  }
  await session(0)
  await until(() => !!document.querySelector('textarea[aria-label="Prompt"]'), "session composer")
  await until(() => !document.querySelector("aside")?.textContent?.includes("Loading workspaces"), "initial workspace load")
  let flashedLoading = false
  const catalogObserver = new MutationObserver(() => {
    if (document.querySelector("aside")?.textContent?.includes("Loading workspaces")) flashedLoading = true
  })
  catalogObserver.observe(document.querySelector("aside")!, { subtree: true, childList: true, characterData: true })
  const textarea = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')!
  const prompt = `Prompt from ${context.mode}`
  textarea.value = prompt
  textarea.dispatchEvent(new Event("input", { bubbles: true }))
  await until(() => !button("Send").disabled, "authenticated Agent channel")
  button("Send").click()
  // Electron reopens Web history; only this prompt's reply may permit archiving.
  await until(() => !!document.querySelector("main")?.textContent?.includes(`Fixture Agent is waiting for approval for ${prompt}`), "current prompt streaming Agent message")
  await until(() => !!document.querySelector("main")?.textContent?.includes(`Read fixture file for ${prompt}`), "current prompt Agent tool call")
  const archive = await openSessionAction("Archive session")
  require(!document.body.innerText.includes("Delete session"), "Sessions must expose Archive, not Delete")
  archive.click()
  await confirmSessionAction("Archive session")
  await until(() => !!document.querySelector("main")?.textContent?.includes("This session is archived"), "archived state")
  const restore = await openSessionAction("Restore session")
  restore.click()
  await confirmSessionAction("Restore session")
  await until(() => !document.querySelector("[role=dialog][data-state=open]") && !document.querySelector("main")?.textContent?.includes("This session is archived"), "restore state")
  // The prompt and archive/restore publish real central catalog updates. Keep
  // observing beyond their coalescing timer to catch a transient loading title.
  await new Promise(resolve => setTimeout(resolve, 2_000))
  catalogObserver.disconnect()
  require(!flashedLoading, "Background catalog updates flashed the workspace loading title")
  await session(1)
  require(context.machines.every((_, index) => !!machineTree(index)?.querySelector('.workspace-row button[aria-expanded="true"]')), "Switching machines must retain both expanded workspace trees")
  await until(() => !!document.querySelector('button[aria-label="Session actions"]'), "second machine conversation snapshot")
  require(!document.querySelector("main")!.textContent!.includes(`Prompt from ${context.mode}`), "Same local Session ID leaked across machines")
  await session(0)
  await until(() => !!document.querySelector("main")?.textContent?.includes(`Prompt from ${context.mode}`), "reattached conversation")
  return { mode: context.mode, offline: false }
}


type CaptureView = "session" | "workspace-edit" | "team-menu" | "account-menu" | "settings-team" | "create-team" | "invite" | "add-machine"

/** Navigation stays within the disposable fixture's authenticated renderer. */
async function prepareCapture(context: BackendClientsContext, view: CaptureView, accountMenuSelector: string): Promise<void> {
  async function until(predicate: () => boolean, description: string): Promise<void> {
    const end = Date.now() + 15_000
    while (!predicate()) {
      if (Date.now() > end) throw new Error(`Screenshot ${description} timed out: ${document.body.innerText}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  async function openAccountMenu(): Promise<HTMLElement> {
    const trigger = document.querySelector<HTMLButtonElement>(accountMenuSelector)!
    trigger.click()
    const menu = () => document.getElementById(trigger.getAttribute("aria-controls") ?? "")
    await until(() => menu()?.getAttribute("role") === "menu", "account menu")
    return menu()!
  }
  const openDialogs = () => [...document.querySelectorAll<HTMLElement>('[role=dialog][data-state=open]')]
  for (const trigger of document.querySelectorAll<HTMLButtonElement>('button[aria-haspopup="menu"][aria-expanded="true"]')) trigger.click()
  for (const dialog of openDialogs().reverse()) {
    const drawerClose = dialog.querySelector<HTMLButtonElement>(':scope.bottom-sheet > header > button[aria-label="Close"]')
    if (drawerClose) drawerClose.click()
    else {
      dialog.focus()
      dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    }
    await until(() => !dialog.isConnected, "close dialog")
  }
  location.hash = `/sessions/${encodeURIComponent(context.sessionId)}?${new URLSearchParams({ machine: context.machines[0]!, team: context.teamId }).toString()}`
  const chatTitle = '[data-window-tab-id="chat"], main[data-mobile-windows] > header h1'
  await until(() => !!document.querySelector(chatTitle)?.textContent?.includes("Machine 0 conversation"), "session")
  if (view !== "session") {
    document.querySelector<HTMLButtonElement>('main button[aria-label="Show sidebar"]')?.click()
    await until(() => !!document.querySelector(accountMenuSelector), "sidebar")
  }
  if (view === "workspace-edit") {
    const row = document.querySelector<HTMLButtonElement>(`aside section[data-machine-id="${context.machines[0]}"] .workspace-row button[aria-expanded]`)
    if (!row) throw new Error("Fixture workspace row is missing")
    const bounds = row.getBoundingClientRect()
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: bounds.left + Math.min(24, bounds.width / 2),
      clientY: bounds.top + bounds.height / 2,
    }))
    await until(() => !!document.querySelector('[role="menu"]'), "workspace context menu")
    const edit = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')].find(button => button.textContent?.trim() === "Edit workspace")
    if (!edit) throw new Error("Edit workspace menu item is missing")
    edit.click()
    await until(() => !!document.querySelector('[role="dialog"][data-state="open"] input[name="workspace-name"]'), "workspace editor")
  } else if (view === "settings-team" || view === "invite") {
    const menu = await openAccountMenu()
    const manage = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Team settings")
    if (!manage) throw new Error("Team settings menu item is missing")
    manage.click()
    await until(() => location.hash === "#/team/settings" && !!document.querySelector("[data-member-id]"), "team settings")
    if (view === "invite") {
      const invite = [...document.querySelectorAll<HTMLButtonElement>("main button")].find(button => button.textContent?.trim() === "Invite")
      if (!invite) throw new Error("Invite button is missing")
      invite.click()
      await until(() => !!document.querySelector('[role=dialog][data-state=open] input[name="invite-email"]'), "invite dialog")
    }
  } else if (view === "create-team") {
    const menu = await openAccountMenu()
    const create = [...menu.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Create a team")
    if (!create) throw new Error("Create a team menu item is missing")
    create.click()
    await until(() => !!document.querySelector('[role=dialog][data-state=open] input[name="team-name"]'), "create team dialog")
  } else if (view === "add-machine") {
    const add = document.querySelector<HTMLButtonElement>('aside button[aria-label="Add machine"]')
    if (!add) throw new Error("Add machine button is missing")
    add.click()
    await until(() => openDialogs().some(dialog => dialog.textContent?.includes("Add a machine")), "add machine dialog")
  } else if (view === "account-menu" || view === "team-menu") {
    await openAccountMenu()
  }
  await document.fonts.ready
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
}

async function captureScreenshots(window: BrowserWindow, context: BackendClientsContext): Promise<void> {
  if (!process.env.DESKFLEET_SMOKE_SCREENSHOTS) return
  const directory = resolve(process.env.DESKFLEET_SMOKE_SCREENSHOTS)
  const prepare = (view: CaptureView) => window.webContents.executeJavaScript(`(${prepareCapture.toString()})(${JSON.stringify(context)},${JSON.stringify(view)},${JSON.stringify(accountMenuSelector)})`)
  await mkdir(directory, { recursive: true })
  await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] })
  for (const [width, height] of [[1100, 740], [800, 600]] as const) {
    window.setContentSize(width, height)
    for (const view of ["session", "workspace-edit", "team-menu", "account-menu", "settings-team", "create-team", "invite", "add-machine"] as const) {
      await prepare(view)
      const image = await window.webContents.capturePage()
      if (image.isEmpty()) throw new Error(`Empty screenshot for ${context.mode} ${view}`)
      await writeFile(join(directory, `${context.mode}-${width}x${height}-${view}.png`), image.toPNG())
    }
  }
  window.setContentSize(1440, 950)
  await prepare("session")
  await window.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] })
  process.stderr.write(`${context.mode} UI screenshots saved to ${directory}\n`)
}

async function openTerminal(machineId: string, local: boolean): Promise<void> {
  // After remote control moved onto WindowManager, permanent tools are Desktop /
  // Files / System (no nested Terminal tab). Shells are top-level `terminal:<id>`
  // windows created from the add-window menu. The prior web smoke leaves a live
  // machine shell on daemon 0; an empty tab strip is not proof the catalog is
  // idle because tabs appear only after `terminals.loaded`. Wait for that, hang
  // up leftovers, then create exactly one shell and wait on its render overlay.
  // Dockview `renderer: "always"` mounts panel bodies in `.dv-render-overlay`,
  // not under `.dv-groupview`, so tab→groupview→.xterm never sees the surface.
  location.hash = `/machines/${machineId}/control`
  const deadline = Date.now() + 30_000
  function activeShellTab(): Element | null {
    return document.querySelector('.dv-active-tab [data-window-tab-id^="terminal:"]')
  }
  function activeShellSurface(): { input: HTMLTextAreaElement | null; rows: Element | null; tabId: string | null; overlays: number } {
    const tab = activeShellTab()
    const overlays = [...document.querySelectorAll<HTMLElement>(".dv-render-overlay")]
    const visible = overlays.filter(node => node.style.visibility !== "hidden")
    const host = visible.find(node => node.querySelector(".xterm")) ?? overlays.find(node => node.querySelector(".xterm"))
    const surface = host?.querySelector(".xterm") ?? null
    return {
      tabId: tab?.getAttribute("data-window-tab-id") ?? null,
      overlays: overlays.length,
      input: surface?.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea") ?? null,
      rows: surface?.querySelector(".xterm-rows") ?? null,
    }
  }
  async function until(predicate: () => boolean, description: string): Promise<void> {
    while (!predicate()) {
      if (Date.now() > deadline) {
        const shell = activeShellSurface()
        const tabs = [...document.querySelectorAll("[data-window-tab-id]")].map(node => node.getAttribute("data-window-tab-id"))
        const loaded = document.querySelector("[data-machine-control-header]")?.getAttribute("data-terminals-loaded")
        throw new Error(`Terminal UI timed out (${description}; hash=${location.hash}; loaded=${loaded ?? "none"}; active=${shell.tabId ?? "none"}; overlays=${shell.overlays}; tabs=${tabs.join(",") || "none"}; readOnly=${shell.input?.readOnly}; rows=${JSON.stringify(shell.rows?.textContent?.slice(-200) ?? "")}): ${document.body.innerText}`)
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  await until(() => !!document.querySelector("[data-machine-control-header]"), "machine control")
  await until(() => !!document.querySelector('[data-window-tab-id="files"], [data-window-tab-id="system"]'), "permanent tools")
  const desktop = !!document.querySelector('[data-window-tab-id="desktop"]')
  if (desktop === local) throw new Error(local ? "Local controls must hide Desktop" : "Remote controls must retain Desktop")
  // `data-terminals-loaded` flips only after the daemon list refresh finishes, so
  // an empty strip here means no machine shells rather than "refresh still pending".
  await until(() => document.querySelector("[data-machine-control-header]")?.getAttribute("data-terminals-loaded") === "true", "terminal catalog loaded")
  const shellTabs = () => document.querySelectorAll('[data-window-tab-id^="terminal:"]')
  while (shellTabs().length) {
    const close = document.querySelector<HTMLButtonElement>('[data-window-tab-id^="terminal:"] button[aria-label^="Close "]')
    if (!close) throw new Error(`Missing close control for leftover shell: ${document.body.innerText}`)
    const id = close.closest("[data-window-tab-id]")?.getAttribute("data-window-tab-id")
    close.click()
    await until(() => !id || !document.querySelector(`[data-window-tab-id="${id}"]`), `close leftover ${id}`)
  }
  await until(() => shellTabs().length === 0, "no leftover shells")
  const addWindow = () => document.querySelector<HTMLButtonElement>('button[aria-label="Add window"]')
  await until(() => !!addWindow() && !addWindow()!.disabled, "add window")
  addWindow()!.click()
  const newTerminal = () => document.querySelector<HTMLElement>('[data-window-type="terminal"]:not([disabled])')
  await until(() => !!newTerminal() && newTerminal()!.getAttribute("data-disabled") !== "true" && newTerminal()!.getAttribute("aria-disabled") !== "true", "new terminal menu")
  newTerminal()!.click()
  await until(() => shellTabs().length === 1 && !!activeShellTab(), "new terminal window selected")
  // Prefer the visible always-renderer overlay that hosts the sole shell xterm.
  await until(() => !!activeShellSurface().rows?.textContent?.trim(), "shell prompt")
  await until(() => {
    const input = activeShellSurface().input
    return !!input && !input.readOnly
  }, "interactive stdin")
  activeShellSurface().input!.focus()
}

/** Enter fixture credentials through the real account form, then approve native login. */
async function authenticateWindow(window: BrowserWindow, context: BackendClientsContext, approve: boolean): Promise<void> {
  const deadline = Date.now() + 30_000
  let submitted = false
  while (Date.now() < deadline) {
    const page = await window.webContents.executeJavaScript(`({email:!!document.querySelector('input[type="email"]'),form:!!document.querySelector('form'),app:!!document.querySelector(${JSON.stringify(accountMenuSelector)})})`).catch(() => undefined) as { email: boolean; form: boolean; app: boolean } | undefined
    if (page?.email && !submitted) {
      await window.webContents.executeJavaScript(`(()=>{const values=${JSON.stringify(context.credentials)};for(const type of ["email","password"]){const value=values[type];const input=document.querySelector('input[type="'+type+'"]');input.value=value;input.dispatchEvent(new Event('input',{bubbles:true}));}document.querySelector('form').requestSubmit();})()`)
      submitted = true
    } else if (page && !page.email && page.form && approve) {
      await window.webContents.executeJavaScript("document.querySelector('form').requestSubmit()")
      return
    } else if (page?.app || (submitted && page && !page.email && !approve)) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  throw new Error(`Account sign-in timed out: ${await window.webContents.executeJavaScript("document.body.innerText")}`)
}

const argument = process.argv.find(value => value.startsWith("--backend-client-context="))
if (!argument) throw new Error("Missing backend client context")
const context = JSON.parse(argument.slice("--backend-client-context=".length)) as BackendClientsContext
app.setPath("userData", context.profileDirectory)
app.setPath("sessionData", context.profileDirectory)
app.commandLine.appendSwitch("lang", "en-US")
registerRendererScheme()
app.on("window-all-closed", () => {})

void app.whenReady().then(async () => {
  configureRendererPermissions()
  const authorizations: BrowserWindow[] = []
  let controller: LocalAgentController | undefined
  let keepAwake: KeepAwakeController | undefined
  let container: Container | undefined
  if (context.mode === "electron") {
    const mainIpc = getMainIpc()
    const agent = new LocalAgentController(join(context.profileDirectory, "settings.json"), createLocalAgentRuntime({ directory: context.daemonDirectory }), state => publishLocalAgentState(state, mainIpc))
    const awake = new KeepAwakeController(join(context.profileDirectory, "keep-awake.json"), powerSaveBlocker)
    controller = agent
    keepAwake = awake
    awake.get()
    await agent.initialize()
    // This fixture exercises signed-in clients; smoke-startup covers first-run setup.
    const onboardingPath = join(context.profileDirectory, "onboarding.json")
    await writeFile(onboardingPath, JSON.stringify({ step: "complete" }))
    container = createContainer()
    provide(container, mainIpcCoreKey, () => mainIpc)
    provide(container, localAgentCoreKey, () => agent)
    provide(container, keepAwakeCoreKey, () => awake)
    provide(container, privacyScreenCoreKey, () => new PrivacyScreenController(join(app.getPath("userData"), "privacy-screen.json")))
    provide(container, notificationSettingsCoreKey, () => new NotificationSettingsController(join(app.getPath("userData"), "notifications.json")))
    provideSettings(container, { daemonDirectory: context.daemonDirectory })
    provideCentralAccount(container, { openAuthorization: async url => {
      const browser = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false } })
      authorizations.push(browser)
      browser.webContents.on("console-message", (event) => { if (event.level === "error") process.stderr.write(`${event.message}\n`) })
      await browser.loadURL(url)
      await authenticateWindow(browser, context, true)
    } })
    provideLocalChannels(container)
    provideMuxChannels(container, (iceServers, events) =>
      nativeMuxPeer(iceServers, events, { relayOnly: context.forceRelay }))
    const onboarding = provideOnboarding(container, { userData: context.profileDirectory, platform: process.platform })
    await onboarding.controller.replace(() => new OnboardingController({
      path: onboardingPath, platform: process.platform, localAgent: agent,
      localNetwork: { request: requestLocalNetworkAccess, openSettings: openLocalNetworkSettings },
    }))
    await start(container)
    protocol.handle(RENDERER_SCHEME, request => {
      const path = resolveRendererResourcePath(request.url, context.rendererDirectory)
      return path ? net.fetch(pathToFileURL(path).toString()) : new Response(null, { status: 400 })
    })
  }
  const window = new BrowserWindow({ show: false, width: 1440, height: 950, webPreferences: {
    ...(context.mode === "electron" ? { preload: context.preloadPath } : {}),
    sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    additionalArguments: ["--deskfleet-locale=en-US"],
  } })
  if (context.mode === "electron") attachMainRenderer(window)
  window.webContents.on("console-message", event => { if (event.level === "error") process.stderr.write(`${event.message}\n`) })
  window.webContents.on("render-process-gone", (_event, details) => { process.send?.({ error: `Renderer exited: ${details.reason}` }); app.exit(1) })
  // Force browser TURN here; the Electron main Mux factory applies the same policy above.
  await window.loadURL("about:blank")
  window.webContents.debugger.attach("1.3")
  await window.webContents.debugger.sendCommand("Page.enable")
  // Use xterm's supported DOM fallback so PTY output is observable without canvas OCR.
  const domTerminal = "const nativeContext=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(type,...args){return /^webgl2?$/.test(type)?null:nativeContext.call(this,type,...args)};"
  await window.webContents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: `Object.defineProperty(navigator,'languages',{get:()=>['en-US']});${domTerminal}window.__deskfleetRtcGuard={blocked:${context.mode === "electron"},forbiddenAttempts:0,connections:0};const NativePeer=window.RTCPeerConnection;window.RTCPeerConnection=class extends NativePeer{constructor(config){const guard=window.__deskfleetRtcGuard;if(guard.blocked){guard.forbiddenAttempts++;throw new Error('WebRTC is disabled for the local channel smoke');}super(${context.forceRelay ? "{...config,iceTransportPolicy:'relay'}" : "config"});guard.connections++;}};` })
  await window.loadURL(context.mode === "web" ? context.webUrl : BUNDLED_RENDERER_URL)
  await window.webContents.executeJavaScript(`(async () => { const end=Date.now()+15000; while(!document.querySelector('form button[type="submit"]:not(:disabled)')) { [...document.querySelectorAll('button')].find(button => button.textContent === 'Skip for now')?.click(); if(Date.now()>end)throw new Error('Login form unavailable at '+location.href+': '+document.body.innerText);await new Promise(r=>setTimeout(r,25)); } })()`)
  await window.webContents.executeJavaScript(`(() => { if(document.querySelector('input[name="server-url"]'))throw new Error('Backend configuration must not be exposed in the UI');document.querySelector('form').requestSubmit(); })()`)
  if (context.mode === "web") await authenticateWindow(window, context, false)
  // Wait from the main process while authentication replaces the Web document.
  const deadline = Date.now() + 30_000
  while (!await window.webContents.executeJavaScript(`!!document.querySelector(${JSON.stringify(accountMenuSelector)}) && !!document.querySelector('aside nav')`).catch(() => false)) {
    if (Date.now() > deadline) throw new Error(`Account login timed out: ${await window.webContents.executeJavaScript("document.body.innerText")}; authorization: ${await Promise.all(authorizations.map(browser => browser.webContents.executeJavaScript("location.href+' '+document.body.innerText")))}`)
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  const result = await window.webContents.executeJavaScript(`(${exercise.toString()})(${JSON.stringify(context)})`)
  if (context.mode === "electron") {
    const probe = await readFile(context.localProbePath, "utf8")
    result.localChannels = await window.webContents.executeJavaScript(`${probe}\nlocalChannelSmoke.exercise(${JSON.stringify({ backend: context.backend, teamId: context.teamId, machineId: context.machines[0], sessionId: context.sessionId })})`)
  }
  await captureScreenshots(window, context)
  await window.webContents.executeJavaScript(`(${openTerminal.toString()})(${JSON.stringify(context.machines[0])},${context.mode === "electron"})`)
  const terminalTitle = `DF_${context.mode}_REMOTE_PTY`
  // Type through xterm's helper textarea in-page (same path as agent smoke). Avoid
  // synthetic ClipboardEvent paste + main-process Return: both race stdin enablement
  // and fail on a hidden BrowserWindow that is not focused.
  const command = process.platform === "win32"
    ? `powershell -NoProfile -Command "Write-Output ('DF_' + '${context.mode}' + '_REMOTE_PTY')"`
    : `printf 'DF_%s_REMOTE_PTY\\n' ${context.mode}`
  await window.webContents.executeJavaScript(`(async()=>{
    const title=${JSON.stringify(terminalTitle)};
    const keys=${JSON.stringify(command + "\r")};
    // Match openTerminal: always-renderer shells live in .dv-render-overlay, not under .dv-groupview.
    const surface=()=>{
      const overlays=[...document.querySelectorAll('.dv-render-overlay')];
      const visible=overlays.filter(node=>node.style.visibility!=='hidden');
      const host=visible.find(node=>node.querySelector('.xterm'))??overlays.find(node=>node.querySelector('.xterm'));
      return host?.querySelector('.xterm')??null;
    };
    const input=surface()?.querySelector('.xterm-helper-textarea');
    if(!input||input.readOnly){
      throw new Error('Terminal stdin not interactive before input (readOnly='+!!input?.readOnly+'; overlays='+document.querySelectorAll('.dv-render-overlay').length+'): '+document.body.innerText);
    }
    input.focus();
    for(const key of keys)input.dispatchEvent(new KeyboardEvent('keypress',{key,charCode:key.charCodeAt(0),bubbles:true}));
    const end=Date.now()+20000;
    while(!(surface()?.querySelector('.xterm-rows')?.textContent.includes(title))){
      if(Date.now()>end){
        const rows=surface()?.querySelector('.xterm-rows')?.textContent??'';
        throw new Error('Terminal PTY output did not return (readOnly='+input.readOnly+'; focused='+(document.activeElement===input)+'; rows='+JSON.stringify(rows.slice(-500))+'): '+document.body.innerText);
      }
      await new Promise(r=>setTimeout(r,25));
    }
    if(window.__deskfleetRtcGuard.forbiddenAttempts)throw new Error('Local interaction attempted WebRTC');
  })()`)
  process.send?.({ phase: "online", result })
  const exit = () => { void Promise.all([container ? stop(container) : undefined, controller?.close()]).finally(() => { keepAwake?.close(); app.exit(0) }) }
  process.on("message", message => {
    if (message && typeof message === "object" && "offline" in message) {
      void window.webContents.executeJavaScript(`(${exercise.toString()})(${JSON.stringify(context)},true)`).then(result => process.send?.({ result }), error => process.send?.({ error: String(error) }))
    } else {
      for (const browser of authorizations) browser.destroy()
      window.destroy()
      exit()
    }
  })
  process.on("disconnect", exit)
}).catch(error => { process.send?.({ error: String(error) }); app.exit(1) })
