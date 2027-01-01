import assert from "node:assert/strict"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { app, BrowserWindow, net, protocol } from "electron"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { createContainer, provide, start } from "injeca"
import { provideAppearance } from "../../src/main/core/appearance.ts"
import { attachMainRenderer, getMainIpc, handleApi } from "../../src/main/core/ipc.ts"
import { desktopPreferencesCoreKey, mainIpcCoreKey } from "../../src/main/core/keys.ts"
import { DesktopPreferencesStore } from "../../src/main/core/preferences-store.ts"
import { configureRendererPermissions, registerRendererScheme, resolveRendererResourcePath } from "../../src/main/core/renderer-protocol.ts"
import { UpdateController, type UpdateDriver } from "../../src/main/core/update-controller.ts"
import { provideUpdates, publishUpdateState } from "../../src/main/core/updates.ts"
import { windowChromeOptions } from "../../src/main/core/window-chrome.ts"
import {
  centralContextEvent, centralEvents, onboardingEvents,
} from "../../src/shared/ipc-events.ts"
import { installOfflineSmokeStubs } from "./smoke-stubs.ts"
import { BUNDLED_RENDERER_URL, RENDERER_SCHEME } from "../../src/shared/renderer-security.ts"

export interface UpdateSmokeContext {
  rendererDirectory: string
  preloadPath: string
  profileDirectory: string
  outputDirectory: string
}
export interface UpdateSmokeResult { downloads: number; installs: number; shutdowns: number; screenshots: string[] }

async function inspectNotice(expected: string | null, readySelector?: string) {
  const deadline = Date.now() + 12_000
  while (true) {
    const notices = [...document.querySelectorAll<HTMLElement>("[data-app-update]")].filter(element => element.checkVisibility())
    const notice = notices[0]
    const button = notice?.querySelector<HTMLButtonElement>("button")
    if (expected === null && !notice && readySelector && document.querySelector(readySelector)) return {}
    const sidebar = notice?.closest("aside")
    if (notices.length === 1 && notice && sidebar && button?.textContent?.trim() === expected) {
      const sheet = sidebar.closest(".bottom-sheet-stage")
      if (sheet) await Promise.allSettled(sheet.getAnimations().map(animation => animation.finished))
      const bounds = notice.getBoundingClientRect()
      // The opening sheet may have laid out offscreen before scrolling into view.
      if (bounds.width && bounds.bottom <= innerHeight + 1) {
        const panel = sidebar.getBoundingClientRect()
        const footer = sidebar.querySelector("footer")?.getBoundingClientRect()
        if (!footer || bounds.top < panel.top + panel.height / 2 || bounds.bottom > footer.top + 1
          || bounds.left < panel.left - 1 || bounds.right > panel.right + 1) throw new Error("Expected the update notice above the sidebar footer")
        if (button.scrollWidth > button.clientWidth || bounds.width < 180) throw new Error("Update notice overflows")
        const action = button.getBoundingClientRect()
        const hit = document.elementFromPoint(action.x + action.width / 2, action.y + action.height / 2)
        if (!button.disabled && !button.contains(hit)) throw new Error("Update button is obscured")
        return { disabled: button.disabled, text: notice.textContent }
      }
    }
    if (Date.now() >= deadline) throw new Error(`Update notice ${expected ?? "hidden"} timed out: ${document.body.innerText}`)
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

async function setAppearance(theme: "light" | "dark", language: "en-US" | "zh-cmn-Hans-CN") {
  const api = (window as unknown as { deskfleet: DeskfleetDesktopApi }).deskfleet
  await api.appearance!.set({ ...await api.appearance!.get(), theme, language })
}

registerRendererScheme()
void app.whenReady().then(async () => {
  const argument = process.argv.find(value => value.startsWith("--updates-smoke-context="))
  if (!argument) throw new Error("Missing update smoke context")
  const context = JSON.parse(argument.slice("--updates-smoke-context=".length)) as UpdateSmokeContext
  configureRendererPermissions()
  protocol.handle(RENDERER_SCHEME, request => {
    const path = resolveRendererResourcePath(request.url, context.rendererDirectory)
    return request.method === "GET" && path ? net.fetch(pathToFileURL(path).toString()) : new Response(null, { status: 400 })
  })
  const preferences = new DesktopPreferencesStore(context.profileDirectory)
  preferences.set("appearance", { ...preferences.get("appearance"), theme: "light", language: "en-US" })
  const container = createContainer()
  provide(container, mainIpcCoreKey, () => getMainIpc())
  provide(container, desktopPreferencesCoreKey, () => preferences)
  provideAppearance(container)
  let version: string | null = null
  let downloads = 0
  let installs = 0
  const installCount = () => installs
  let shutdowns = 0
  let progress: ((percent: number) => void) | undefined
  let finishDownload: (() => void) | undefined
  let releaseShutdown: (() => void) | undefined
  const driver: UpdateDriver = {
    check: async () => version,
    async download(onProgress) {
      downloads++
      if (downloads === 1) throw new Error("Download interrupted by smoke fixture")
      progress = onProgress
      await new Promise<void>(resolve => { finishDownload = resolve })
    },
    install() { assert.equal(shutdowns, 1, "Installation must wait for shutdown"); installs++ },
    close() {},
  }
  const controller = new UpdateController(driver, state => publishUpdateState(state, getMainIpc()), async () => {
    await new Promise<void>(resolve => { releaseShutdown = resolve })
    shutdowns++
  }, undefined, false)
  const updates = provideUpdates(container)
  await updates.updates.replace(() => ({ controller, settings: undefined }))
  await start(container)
  const catalog = {
    teamId: "1", machineId: "1", machineName: "Development computer", sessions: [], sessionIds: [], workspaces: [
      { id: "1", name: "DeskFleet", worktrees: [{ id: "1", workspaceId: "1", directories: [{ path: "/projects/deskfleet" }] }] },
    ],
  }
  installOfflineSmokeStubs("/projects/worktrees", catalog)
  const machine = { id: catalog.machineId, teamId: "team-1", name: catalog.machineName, originId: "fixture-origin", localMachineId: "1", online: false, capabilities: {} }
  let hasMachine = false
  handleApi(getMainIpc(), {
    onboardingGet: onboardingEvents.get, centralStatus: centralEvents.status, centralSite: centralEvents.site,
    centralTeams: centralEvents.teams, centralMachines: centralEvents.machines, centralMembers: centralEvents.members, centralContext: centralContextEvent,
    centralCatalog: centralEvents.catalog, centralSessions: centralEvents.sessions,
  }, {
    onboardingGet: () => ({ step: "complete", permissionSteps: [] }),
    centralStatus: () => ({ serverUrl: "https://fleet.example", siteAdmin: false, user: { id: "user-1", name: "Ada", email: "ada@example.test" } }),
    centralSite: () => ({ siteName: "DeskFleet", announcement: "", allowTeamCreation: true, termsOfServiceUrl: "", privacyTermsUrl: "", telemetryEnabled: false }),
    centralTeams: () => [{ id: "team-1", name: "Design team", role: "admin" }],
    centralMachines: () => hasMachine ? [machine] : [], centralMembers: () => [],
    centralCatalog: () => ({ machineId: machine.id, snapshot: { ...catalog, teamId: machine.teamId }, lastObservedAt: new Date().toISOString() }),
    centralSessions: () => [],
    centralContext: () => ({ os: { name: "fixture", version: "fixture" }, architecture: process.arch, appVersion: "0.2.2", electronVersion: process.versions.electron, nodeVersion: process.versions.node, chromeVersion: process.versions.chrome }),
  })
  process.on("message", () => { controller.close(); app.quit() })
  process.on("disconnect", () => { controller.close(); app.quit() })
  async function createWindow(account = false): Promise<BrowserWindow> {
    const window = new BrowserWindow({
      show: false, width: 1200, height: 800, ...windowChromeOptions(process.platform),
      webPreferences: {
        preload: context.preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false, offscreen: true,
        additionalArguments: ["--deskfleet-locale=en-US", ...(account ? ["--updates-account"] : [])],
      },
    })
    attachMainRenderer(window)
    window.webContents.on("render-process-gone", (_event, details) => process.send?.({ error: `Renderer exited: ${details.reason}` }))
    await window.loadURL(`${BUNDLED_RENDERER_URL}#/`)
    return window
  }
  const screenshots: string[] = []
  const inspect = (window: BrowserWindow, expected: string | null, readySelector?: string) =>
    window.webContents.executeJavaScript(`(${inspectNotice.toString()})(${JSON.stringify(expected)}, ${JSON.stringify(readySelector)})`) as Promise<{ disabled?: boolean; text?: string }>
  async function screenshot(window: BrowserWindow, name: string): Promise<void> {
    const path = join(context.outputDirectory, `${name}.png`)
    await new Promise(resolve => setTimeout(resolve, 250))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Update screenshot paint timed out")), 5_000)
      window.webContents.once("paint", () => { clearTimeout(timer); resolve() })
      window.webContents.invalidate()
    })
    const image = await window.webContents.capturePage(undefined, { stayHidden: true })
    await writeFile(path, image.toPNG())
    screenshots.push(path)
  }
  const local = await createWindow()
  controller.start()
  await inspect(local, null, "aside footer")
  assert.equal(downloads, 0)
  version = "0.2.0"
  await controller.check()
  assert.equal((await inspect(local, "Update and restart")).disabled, false)
  assert.equal(downloads, 0, "Available updates must not download before a click")
  await screenshot(local, "updates-available-en-light")
  const toggleSidebar = (window: BrowserWindow) => window.webContents.executeJavaScript(`document.querySelector("[data-sidebar-icon]").closest("button").click()`)
  await toggleSidebar(local)
  await inspect(local, null, 'aside[inert]')
  await screenshot(local, "updates-collapsed-en-light")
  await toggleSidebar(local)
  await inspect(local, "Update and restart")
  const account = await createWindow(true)
  await inspect(account, "Update and restart")
  await screenshot(account, "updates-account-en-light")
  account.destroy()
  hasMachine = true
  const selected = await createWindow(true)
  await inspect(selected, "Update and restart")
  assert.equal(await selected.webContents.executeJavaScript(`!!document.querySelector("aside [data-sidebar-panel]")`), true)
  await screenshot(selected, "updates-account-machine-en-light")
  await toggleSidebar(selected)
  await inspect(selected, null, 'aside[inert]')
  await toggleSidebar(selected)
  await inspect(selected, "Update and restart")
  await selected.webContents.executeJavaScript(`location.hash = "#/settings/appearance"`)
  await inspect(selected, null, "#appearance-interface-font")
  selected.destroy()
  await local.webContents.executeJavaScript(`(${setAppearance.toString()})("dark", "zh-cmn-Hans-CN")`)
  await inspect(local, "更新并重启")
  await screenshot(local, "updates-available-zh-dark")
  await local.webContents.executeJavaScript(`(() => {
    const separator = document.querySelector('[role="separator"][aria-orientation="vertical"]')
    for (let index = 0; index < 4; index++) separator.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }))
  })()`)
  await inspect(local, "更新并重启")
  local.setSize(960, 700)
  await local.webContents.executeJavaScript(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))`)
  await inspect(local, "更新并重启")
  await screenshot(local, "updates-minimum-zh-dark")
  // At compact widths the same notices follow the navigation sheet.
  local.setContentSize(700, 600)
  await inspect(local, null, '[data-sidebar-icon="bottom"]')
  await toggleSidebar(local)
  await inspect(local, "更新并重启")
  await screenshot(local, "updates-compact-zh-dark")
  local.setSize(960, 700)
  await inspect(local, "更新并重启")
  const click = () => local.webContents.executeJavaScript(`document.querySelector('[data-app-update] button').click()`)
  await click()
  await inspect(local, "重试更新")
  assert.equal(downloads, 1)
  assert.equal(installs, 0)
  await screenshot(local, "updates-error-zh-dark")
  await click()
  await inspect(local, "正在下载 0%")
  assert.equal(downloads, 2)
  progress!(37)
  assert.equal((await inspect(local, "正在下载 37%")).disabled, true)
  const fill = await local.webContents.executeJavaScript(`document.querySelector('[data-app-update] button').style.backgroundImage`) as string
  assert.equal(fill, "linear-gradient(to right, var(--ui-color-action-hover) 37%, transparent 37%)", "Download button background must trace progress")
  await click()
  assert.equal(downloads, 2, "Disabled progress button must not start another download")
  await screenshot(local, "updates-downloading-zh-dark")
  progress!(100)
  finishDownload!()
  await inspect(local, "正在重启…")
  assert.equal(installs, 0, "Installer must wait for the shutdown barrier")
  await screenshot(local, "updates-installing-zh-dark")
  releaseShutdown!()
  const deadline = Date.now() + 5_000
  while (installCount() !== 1) {
    if (Date.now() >= deadline) throw new Error("Installation did not follow shutdown")
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(shutdowns, 1)
  controller.close()
  process.send?.({ result: { downloads, installs, shutdowns, screenshots } satisfies UpdateSmokeResult })
}).catch(error => { process.send?.({ error: String(error) }); app.quit() })
