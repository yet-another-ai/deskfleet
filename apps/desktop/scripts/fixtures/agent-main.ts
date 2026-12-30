import { app, BrowserWindow, net, protocol } from "electron"
import { execFile } from "node:child_process"
import { writeFile } from "node:fs/promises"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { installSmokeMachine } from "./smoke-machine-client.ts"
import { attachMainRenderer } from "../../src/main/core/ipc.ts"
import { configureRendererPermissions, registerRendererScheme, resolveRendererResourcePath } from "../../src/main/core/renderer-protocol.ts"
import { BUNDLED_RENDERER_URL, RENDERER_SCHEME } from "../../src/shared/renderer-security.ts"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"

export interface AgentSmokeContext {
  phase: "create" | "restore"
  rendererDirectory: string
  preloadPath: string
  repository: string
  screenshotPath: string
  questionScreenshotPath: string
  completionScreenshotPath: string
  sessionId?: string
  workspaceId?: string
  worktreeId?: string
  providerId?: string
  agentTerminalId?: string
}
export interface AgentSmokeResult {
  sessionId: string
  workspaceId: string
  worktreeId: string
  providerId: string
  conversationEntries: number
  permissionId: string
  agentTerminalId: string
}

const execute = promisify(execFile)

/** Exercise production Git reads and rendering independently of provider events. */
async function exerciseGitChanges(phase: "initial" | "live" | "restore"): Promise<void> {
  async function until(predicate: () => boolean, label: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error(`${label} timed out; renderer: ${document.body.innerText.slice(-5_000)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  const diff = (path?: string, kind?: string) => [...document.querySelectorAll<HTMLElement>("[data-git-diff]")].find(element => !path || (element.dataset.gitPath === path && element.dataset.gitKind === kind))
  const changes = () => document.querySelector<HTMLElement>('aside[aria-label="Changes"]')
  function row(path: string, kind: string): HTMLButtonElement | undefined {
    return [...document.querySelectorAll<HTMLButtonElement>("button[data-git-path][data-git-kind]")]
      .find(element => element.dataset.gitPath === path && element.dataset.gitKind === kind)
  }
  async function open(path: string, kind: string, expected: string): Promise<void> {
    await until(() => { const button = row(path, kind); return !!button && !button.disabled }, `Git ${kind} ${path}`)
    if (row(path, kind)!.getAttribute("aria-expanded") !== "true") row(path, kind)!.click()
    await until(() => !!diff(path, kind)?.innerText.includes(expected), `Git ${kind} preview`)
    const view = diff(path, kind)!
    const aside = changes()
    const style = getComputedStyle(view)
    if (!aside?.contains(view) || view.closest("[role=dialog]") || view.getAttribute("role") === "dialog" || style.display !== "flex" || style.flexDirection !== "column") {
      throw new Error(`Git diff must render inline in the Changes panel as a column; got ${style.display}/${style.flexDirection}`)
    }
    const viewBox = view.getBoundingClientRect()
    const asideBox = aside.getBoundingClientRect()
    if (viewBox.left < asideBox.left - 1 || viewBox.right > asideBox.right + 1) {
      throw new Error("Inline Git diff must stay within the Changes panel width")
    }
  }
  async function close(path: string, kind: string): Promise<void> {
    const button = () => [...document.querySelectorAll<HTMLButtonElement>("button[aria-expanded='true'][data-git-path][data-git-kind]")]
      .find(element => element.dataset.gitPath === path && element.dataset.gitKind === kind)
    if (!button()) throw new Error("Git diff collapse button was missing")
    button()!.click()
    await until(() => !diff(path, kind), "Git diff collapse")
  }
  async function setTree(open: boolean): Promise<void> {
    const toggle = () => document.querySelector<HTMLButtonElement>("[data-git-tree-toggle]")
    await until(() => !!toggle() && toggle()!.getAttribute("aria-disabled") !== "true", "Git file tree toggle")
    if ((toggle()!.getAttribute("aria-pressed") === "true") === open) return
    toggle()!.click()
    await until(() => (toggle()!.getAttribute("aria-pressed") === "true") === open && !!document.querySelector("[data-git-tree]") === open, open ? "Git file tree open" : "Git file tree closed")
  }

  if (phase !== "live") {
    if (!changes()) throw new Error("Changes panel was missing")
    const uncommitted = changes()!.querySelector<HTMLButtonElement>('[data-git-mode="uncommitted"]')
    if (!uncommitted) throw new Error("Uncommitted change mode was missing")
    if (uncommitted.getAttribute("aria-pressed") !== "true") uncommitted.click()
    if (phase === "initial") {
      if (document.querySelector("[data-git-tree]")) throw new Error("File tree must stay hidden until the toggle opens it")
      await open("README.md", "staged", "+Smoke staged baseline")
      await close("README.md", "staged")
      await open("new-file.txt", "untracked", "+Smoke untracked file")
      await close("new-file.txt", "untracked")
    }
    await open("README.md", "unstaged", phase === "initial" ? "+Smoke diff first version" : "+Smoke diff live version")
    if (phase === "initial") {
      await setTree(true)
      const split = document.querySelector<HTMLElement>("[data-git-split]")
      const tree = document.querySelector<HTMLElement>("[data-git-tree]")
      const cards = document.querySelector<HTMLElement>("[data-git-cards]")
      const view = diff("README.md", "unstaged")
      const splitStyle = split ? getComputedStyle(split) : undefined
      if (!split || !tree || !cards || !view || !cards.contains(view) || splitStyle!.display !== "flex" || splitStyle!.flexDirection !== "row" || tree.getBoundingClientRect().right > cards.getBoundingClientRect().left + 1) {
        throw new Error("Open file tree must sit to the left of the diff cards")
      }
      const before = view.getBoundingClientRect().top
      row("new-file.txt", "untracked")!.click()
      await until(() => Math.abs((diff("new-file.txt", "untracked")?.getBoundingClientRect().top ?? 0) - before) < 80 || !!diff("new-file.txt", "untracked"), "Tree click jumps to the file card")
      await open("README.md", "unstaged", "+Smoke diff first version")
      await setTree(false)
    }
  } else {
    await until(() => !!diff("README.md", "unstaged")?.innerText.includes("+Smoke diff live version") && !diff("README.md", "unstaged")!.innerText.includes("+Smoke diff first version"), "Live Git diff refresh without agent events")
  }
  const view = diff("README.md", "unstaged")!
  const aside = changes()!
  // The virtualized cards share one scroll viewport. Their headers stick to
  // its top while the patch scrolls, including cards below the first one.
  const content = view.closest<HTMLElement>("[data-git-cards] [data-reka-scroll-area-viewport]")
  if (!content) throw new Error("Git cards viewport was missing")
  const header = view.querySelector("header")!
  const previous = content.scrollTop
  const top = content.getBoundingClientRect().top
  const offset = view.getBoundingClientRect().top - top + previous
  content.scrollTop = offset + 100
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  if (view.getBoundingClientRect().top > top - 98 || Math.abs(header.getBoundingClientRect().top - top) > 2 || content.getBoundingClientRect().bottom > aside.getBoundingClientRect().bottom + 1) {
    throw new Error("Long Git diffs must scroll while their sticky headers stay visible within the Changes panel")
  }
  content.scrollTop = previous
}

// Evaluate in the production renderer with its production sandboxed preload.
async function exerciseAgent(context: AgentSmokeContext): Promise<AgentSmokeResult> {
  const api = (window as unknown as { deskfleet: DeskfleetDesktopApi }).deskfleet
  function require(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message)
  }
  async function until(predicate: () => boolean | Promise<boolean>, label: string): Promise<void> {
    const deadline = Date.now() + 20_000
    while (!await predicate()) {
      if (Date.now() > deadline) throw new Error(`${label} timed out; route ${location.hash}; renderer: ${document.body.innerText.slice(-5_000)}`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }
  function button(label: string, scope: ParentNode = document): HTMLButtonElement | undefined {
    return [...scope.querySelectorAll("button")].find(element => element.getAttribute("aria-label") === label || element.textContent?.trim() === label)
  }
  async function click(label: string, scope: () => ParentNode = () => document): Promise<void> {
    await until(() => { const value = button(label, scope()); return !!value && !value.disabled && value.getAttribute("aria-disabled") !== "true" }, `Button ${label}`)
    button(label, scope())!.click()
  }
  const conversation = () => document.querySelector<HTMLOListElement>('[aria-label="Conversation"]')
  const backlog = () => document.querySelector<HTMLElement>('[aria-label="Queued"]')
  const permissions = () => document.querySelector<HTMLElement>('[aria-label="Permissions"]')
  const question = () => conversation()?.querySelector<HTMLElement>('[data-testid="agent-elicitation"]')
  const prompt = () => document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Prompt"]')
  const configuration = () => document.querySelector<HTMLElement>("[data-agent-configuration-menu]")
  const configurationTrigger = () => document.querySelector<HTMLButtonElement>("[data-agent-configuration-trigger]")
  const configurationControl = (kind: "agent" | "model" | "reasoning") => configuration()?.querySelector<HTMLButtonElement>(`[data-agent-control="${kind}"]`)
  const configurationChoice = (value: string) => document.querySelector<HTMLButtonElement>(`[data-agent-configuration-options] [role="menuitemradio"][data-value="${value}"]`)
  async function expandConfiguration(): Promise<void> {
    await until(() => !!configurationTrigger() && !configurationTrigger()!.disabled, "Agent configuration trigger")
    if (!configuration()) configurationTrigger()!.click()
    await until(() => {
      const controls = configuration()?.querySelectorAll<HTMLButtonElement>("[data-agent-control]")
      return controls?.length === 4 && !configurationControl("model")?.hasAttribute("data-disabled") && !configurationControl("reasoning")?.hasAttribute("data-disabled")
    }, "Dynamic Agent, model, and reasoning menu")
    require(configuration()!.querySelector('[data-agent-control="agent"]')?.textContent?.includes("Codex"), "Agent menu must display Codex")
  }
  async function openConfigurationOptions(kind: "agent" | "model" | "reasoning"): Promise<void> {
    await expandConfiguration()
    configurationControl(kind)!.click()
    await until(() => !!document.querySelector('[data-agent-configuration-options] [role="menuitemradio"]'), `${kind} choices`)
    if (kind === "model") require(configurationChoice("fast")?.textContent?.trim() === "Smoke Fast", "Model options must come from the provider")
  }
  function selectedConfiguration(kind: "agent" | "model" | "reasoning") {
    return configurationControl(kind)?.dataset.value
  }
  async function selectConfiguration(kind: "agent" | "model" | "reasoning", value: string): Promise<void> {
    await openConfigurationOptions(kind)
    await until(() => !!configurationChoice(value) && !configurationChoice(value)!.hasAttribute("data-disabled"), `${value} choice`)
    configurationChoice(value)!.click()
    await until(() => selectedConfiguration(kind) === value, `Confirmed agent configuration ${value}`)
  }
  async function collapseConfiguration(): Promise<void> {
    if (configuration()) configurationTrigger()!.click()
    await until(() => !configuration(), "Collapsed Agent configuration")
  }
  async function send(text: string, label: string): Promise<void> {
    await until(() => !!prompt(), "Prompt composer")
    prompt()!.value = text
    prompt()!.dispatchEvent(new Event("input", { bubbles: true }))
    await click(label)
    await until(() => prompt()?.value === "", `Submission ${text}`)
  }
  async function verifyCompletions(): Promise<void> {
    const original = "Smoke first prompt"
    const menu = () => document.querySelector<HTMLElement>("[data-composer-completions]")
    const option = (kind: string) => menu()?.querySelector<HTMLButtonElement>(`[data-completion-kind="${kind}"]`)
    const mention = (kind: string) => document.querySelector<HTMLElement>(`[data-mention-kind="${kind}"]`)
    async function type(text: string): Promise<void> {
      await until(() => !!prompt(), "Prompt composer")
      const input = prompt()!
      input.focus()
      input.dispatchEvent(new FocusEvent("focus"))
      input.value = text
      input.setSelectionRange(text.length, text.length)
      input.dispatchEvent(new Event("input", { bubbles: true }))
    }
    async function remove(kind: string): Promise<void> {
      const removeButton = mention(kind)?.querySelector<HTMLButtonElement>('button[aria-label^="Remove reference"]')
      require(removeButton, `Selected ${kind} reference must have a remove action`)
      removeButton.click()
      await until(() => !mention(kind), `Removed ${kind} reference`)
      require(prompt()?.value.trim() === original, `Removing ${kind} must preserve the surrounding prompt`)
    }
    await type(`${original} @README`)
    await until(() => !!option("file")?.textContent?.includes("README.md"), "Workspace file completion")
    require(prompt()!.getAttribute("aria-expanded") === "true" && menu()?.querySelector('[role="listbox"]'), "File results must be an accessible completion menu")
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    console.info("deskfleet-completion-preview")
    await until(() => (window as unknown as { completionPreviewCaptured?: boolean }).completionPreviewCaptured === true, "Completion screenshot captured")
    prompt()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))
    await until(() => !!mention("file"), "Selected file reference")
    require(prompt()?.value === `${original} @README.md `, "File selection must complete only the token")
    await remove("file")
    await type("/com")
    await until(() => !!option("command")?.textContent?.includes("compact") && menu()?.querySelector('[role="listbox"]')?.getAttribute("aria-busy") === "false", "Provider slash command completion")
    prompt()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    await until(() => prompt()?.value === "/compact " && !menu(), "Selected slash command without submitting")
    require(location.hash === "#/" && !document.querySelector("[data-composer-mentions]"), "Command completion must remain a plain draft")
    await type(`${original} $rev`)
    await until(() => !!option("skill")?.textContent?.includes("review"), "Provider skill completion")
    option("skill")!.click()
    await until(() => !!mention("skill"), "Selected provider skill")
    require(prompt()?.value === `${original} $review `, "Native skill completion must work within the prompt")
    await remove("skill")
    await type(original)
    await until(() => !menu() && prompt()?.value === original, "Restored original smoke prompt")
    require((await api.catalog.list()).workspaces[0]!.worktrees.length === 1, "Completion discovery must not create a managed Session Worktree")
  }
  async function openSession(id: string): Promise<void> {
    const link = () => document.querySelector<HTMLAnchorElement>(`a[href="#/sessions/${id}"]`)
    await until(() => !!link(), "Session sidebar link")
    link()!.click()
    await until(() => location.hash === `#/sessions/${id}` && !!conversation(), "Session navigation")
  }
  async function verifySessionPrimitives(): Promise<void> {
    // Exercise the production Vapor/VDOM boundary: unit tests alone cannot catch
    // as-child dropping trigger attributes and listeners from a Vapor slot.
    await until(() => !!button("Session actions") && !button("Session actions")!.disabled, "Session actions trigger")
    const trigger = button("Session actions")!
    require(trigger.getAttribute("aria-haspopup") === "menu" && trigger.getAttribute("aria-expanded") === "false", "Session action IconButton must retain its menu trigger attributes")
    // UiTooltip ignores non-keyboard focus so programmatic focus no longer opens it; hover still
    // exercises the Vapor as-child path that forwards aria-describedby onto the trigger.
    trigger.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, cancelable: true, pointerType: "mouse", clientX: 1, clientY: 1 }))
    await until(() => {
      const tooltip = document.getElementById(trigger.getAttribute("aria-describedby") ?? "")
      return tooltip?.getAttribute("role") === "tooltip" && tooltip.textContent?.trim() === "Session actions"
    }, "IconButton tooltip and accessible description")
    trigger.dispatchEvent(new PointerEvent("pointerleave", { bubbles: true, cancelable: true, pointerType: "mouse" }))
    await until(() => !trigger.hasAttribute("aria-describedby"), "Closed IconButton tooltip")
    trigger.focus()
    // A hidden BrowserWindow updates activeElement without emitting native focus.
    trigger.dispatchEvent(new FocusEvent("focus"))
    trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
    const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Session actions"]')
    await until(() => !!menu() && trigger.getAttribute("aria-expanded") === "true" && !!menu()!.querySelector('[role="menuitem"]'), "Session action menu opened by keyboard")
    require(trigger.getAttribute("aria-controls") === menu()!.id, "Session action trigger must identify its rendered menu")
    await until(() => !!menu()?.contains(document.activeElement), "Session action menu receives focus")
    if (document.activeElement === menu()) menu()!.dispatchEvent(new FocusEvent("focus"))
    await until(() => !!menu()?.contains(document.activeElement) && document.activeElement?.getAttribute("role") === "menuitem", "Session action menu keyboard focus")
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))
    await until(() => !menu() && trigger.getAttribute("aria-expanded") === "false" && document.activeElement === trigger, "Session action menu Escape restores trigger focus")
    trigger.dispatchEvent(new FocusEvent("blur"))
    prompt()?.focus()
  }
  async function verifyConversation(): Promise<void> {
    // Finished turns fold their work; expand every turn to inspect the full persisted journal.
    const folded = () => conversation()?.querySelectorAll<HTMLButtonElement>('[data-turn-work][aria-expanded="false"]') ?? []
    for (const toggle of folded()) toggle.click()
    await until(() => !folded().length, "Expanded turn work")
    const text = conversation()?.innerText ?? ""
    for (const marker of ["Smoke first prompt", "stream one 中文", "stream two", "Smoke selected steer", "steer received", "permission accepted", "question answered", "Smoke queued candidate", "queued reply", "Smoke changed model prompt", "changed model reply"]) {
      require(text.split(marker).length === 2, `Expected exactly one ${marker} in persisted conversation: ${text}`)
    }
    require(!backlog(), "All submitted inputs should have left the backlog")
    require(!!conversation()?.querySelector("[data-permission-id]")?.textContent?.includes("Allow smoke edit"), "Resolved permission choice was not retained")
    require(!permissions(), "Resolved permission must not be actionable")
    require(question()?.textContent?.includes("Inline form") && question()?.textContent?.includes("Support keyboard navigation."), "User answers were not retained in conversation history")
    require(!question()?.querySelector('[data-testid="elicitation-submit"]'), "Answered question must not remain actionable")
  }

  await until(() => !!button("Add workspace") && button("Add workspace")!.getAttribute("aria-disabled") !== "true", "Daemon catalog connection")
  let sessionId = context.sessionId
  let workspaceId = context.workspaceId
  let worktreeId = context.worktreeId
  let providerId = context.providerId
  if (context.phase === "create") {
    require((await api.catalog.list()).workspaces.length === 0, "Smoke catalog must start empty")
    const workspace = await api.catalog.createWorkspace("Agent smoke workspace", [{ path: context.repository }])
    workspaceId = workspace.id
    const configuredProvider = await api.providers.create({ template: "codex", name: "Smoke Codex", binaryPath: `${context.repository}/smoke-codex`, env: { DESKFLEET_SMOKE_PROFILE: "configured" } })
    providerId = configuredProvider.id
    await until(() => [...document.querySelectorAll("[data-composer-context]")].some(element => element.textContent?.includes(workspace.name)), "New Session workspace target")
    require(location.hash === "#/", "Initial route must be New Session")
    const worktree = document.querySelector<HTMLElement>('[aria-label="New worktree"]')!
    if (worktree.getAttribute("aria-checked") !== "true") worktree.click()
    await until(() => worktree.getAttribute("aria-checked") === "true", "New worktree selected")
    await expandConfiguration()
    await selectConfiguration("agent", providerId)
    require(configurationControl("agent")?.textContent?.includes("Smoke Codex"), "Agent submenu must select the configured provider")
    await selectConfiguration("model", "fast")
    await selectConfiguration("reasoning", "high")
    require((await api.catalog.list()).workspaces[0]!.worktrees.length === 1, "Draft model discovery must not create a managed Session Worktree")
    await collapseConfiguration()
    await verifyCompletions()
    await send("Smoke first prompt", "Send")
    const createdSessionId = () => /^#\/sessions\/([0-9]+)(?:\?|$)/u.exec(location.hash)?.[1]
    await until(() => !!createdSessionId(), "Created Session route")
    sessionId = createdSessionId()!
    await until(() => !!conversation()?.innerText.includes("stream two") && !!button("Cancel turn"), "Live streamed response before turn completion")
    await verifySessionPrimitives()
    await send("Smoke queued candidate", "Add to backlog")
    await send("Smoke selected steer", "Add to backlog")
    await until(() => !!backlog()?.querySelector("[data-backlog-toggle]"), "Collapsed backlog")
    backlog()!.querySelector<HTMLButtonElement>("[data-backlog-toggle]")!.click()
    await until(() => backlog()?.querySelectorAll("li[data-input-id]").length === 2, "Two visible backlog candidates")
    const selected = () => [...backlog()!.querySelectorAll<HTMLElement>("li[data-input-id]")].find(element => element.innerText.includes("Smoke selected steer"))!
    await click("Steer now", selected)
    await until(() => !!button("Allow smoke edit", permissions() ?? document), "Live permission request")
    require(backlog()?.innerText.includes("Smoke queued candidate"), "Steering a selected candidate must retain the older candidate")
    require(!backlog()?.innerText.includes("Smoke selected steer"), "Steered input remained in the candidate list")
    const permissionId = permissions()!.querySelector("[data-permission-id]")!.getAttribute("data-permission-id")
    const newSession = document.querySelector<HTMLAnchorElement>('a[href="#/"]')
    require(newSession, "New Session navigation link was missing")
    newSession.click()
    await until(() => location.hash === "#/" && !conversation(), "Leaving the running Session")
    await openSession(sessionId)
    await until(() => !!button("Allow smoke edit", permissions() ?? document), "Pending permission after returning")
    require(permissions()!.querySelector("[data-permission-id]")!.getAttribute("data-permission-id") === permissionId, "Returning created a second permission request")
    await click("Allow smoke edit", () => permissions()!)
    await until(() => !!question()?.querySelector('[data-testid="elicitation-submit"]'), "Inline user question")
    const choice = question()!.querySelector<HTMLButtonElement>('[role="radio"][value="Inline form"]')
    const detail = question()!.querySelector<HTMLInputElement>('input[name="details"]')
    require(choice && detail, "Question must render choice and free-text fields")
    choice.click()
    detail.value = "Support keyboard navigation."
    detail.dispatchEvent(new Event("input", { bubbles: true }))
    const questionId = question()!.dataset.elicitationId
    newSession.click()
    await until(() => location.hash === "#/" && !conversation(), "Leaving the question pending")
    await openSession(sessionId)
    await until(() => question()?.dataset.elicitationId === questionId, "Same question after returning")
    require(question()!.querySelector('[role="radio"][value="Inline form"]')?.getAttribute("aria-checked") === "true", "Question choice draft was lost during navigation")
    require(question()!.querySelector<HTMLInputElement>('input[name="details"]')?.value === "Support keyboard navigation.", "Question text draft was lost during navigation")
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    console.info("deskfleet-elicitation-preview")
    await until(() => (window as unknown as { elicitationPreviewCaptured?: boolean }).elicitationPreviewCaptured === true, "Question screenshot captured")
    const submit = question()!.querySelector<HTMLButtonElement>('[data-testid="elicitation-submit"]')
    require(submit && !submit.disabled, "Valid question answers must be submittable")
    submit.click()
    await until(() => !!conversation()?.innerText.includes("queued reply") && !button("Cancel turn") && !backlog(), "Backlog execution after permission and first turn completion")
    await expandConfiguration()
    require(selectedConfiguration("agent") === providerId, "A running Session must retain its selected provider")
    require(selectedConfiguration("model") === "fast" && selectedConfiguration("reasoning") === "high", "A running Session must retain its draft model and reasoning selections")
    await selectConfiguration("model", "balanced")
    await until(() => selectedConfiguration("reasoning") === "medium", "Updated reasoning configuration for the new model")
    await collapseConfiguration()
    await send("Smoke changed model prompt", "Send")
    await until(() => !!conversation()?.innerText.includes("changed model reply") && !button("Cancel turn"), "Prompt with updated Session model")
    const catalog = await api.catalog.list()
    const worktrees = catalog.workspaces.find(value => value.id === workspaceId)!.worktrees.filter(value => value.sessionId === sessionId)
    require(worktrees.length === 1 && worktrees[0]!.directories[0]?.path !== context.repository, "Session must own exactly one derived Git Worktree")
    worktreeId = worktrees[0]!.id
  } else {
    require(sessionId && workspaceId && worktreeId && providerId, "Restore identities are required")
    await openSession(sessionId)
    await until(() => !!conversation()?.innerText.includes("changed model reply"), "Conversation replay after daemon restart")
    await verifySessionPrimitives()
    require(![...document.querySelectorAll('[role="status"]')].some(element => /stopped|interrupted|Resume/u.test(element.textContent ?? "")), "An interrupted agent must not ask to be resumed")
    const workspace = (await api.catalog.list()).workspaces.find(value => value.id === workspaceId)
    require(workspace?.worktrees.some(value => value.id === worktreeId && value.sessionId === sessionId), "Restart replaced the Session's Worktree")
    require(!button("Cancel turn"), "Restart must not silently re-run a completed prompt")
  }
  await until(() => ![...document.querySelectorAll('[role="status"]')].some(element => element.textContent?.includes("Restoring conversation")), "History replay completed")
  await verifyConversation()
  for (const group of conversation()!.querySelectorAll<HTMLButtonElement>('[data-activity-trigger][aria-expanded="false"]')) group.click()
  const providerTerminal = () => conversation()?.querySelector<HTMLElement>('[data-agent-terminal="smoke-provider-terminal"]')
  for (let attempt = 0; attempt < 2; attempt++) {
    await click("Run provider smoke terminal", () => conversation()!)
    await until(() => !!providerTerminal(), "Expanded provider-owned ACP terminal")
    providerTerminal()!.scrollIntoView({ block: "center" })
    const rows = () => [...providerTerminal()!.querySelectorAll(".xterm-rows > div")].map(row => row.textContent?.trim() ?? "")
    await until(() => !!providerTerminal()?.querySelector('[data-connection="ended"]') && rows().includes("PROVIDER_SMOKE_OUTPUT:终端") && rows().includes("PROVIDER_SMOKE_NEXT:第二行"), "Provider ACP metadata renders UTF-8 output on separate lines")
    require(providerTerminal()!.innerText.includes("Read only") && providerTerminal()!.innerText.includes("Process exited (3)"), "Provider terminal must retain its read-only label and exit status")
    require(providerTerminal()!.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.readOnly, "Provider terminal input must be disabled")
    require(!providerTerminal()!.querySelector('[data-connection="error"]'), "Provider terminal output must not invoke a missing daemon terminal")
    require(rows().filter(row => row === "PROVIDER_SMOKE_OUTPUT:终端").length === 1 && rows().filter(row => row === "PROVIDER_SMOKE_NEXT:第二行").length === 1, "Provider terminal replay must not duplicate streamed chunks")
    await click("Run provider smoke terminal", () => conversation()!)
    await until(() => !providerTerminal(), "Collapsed provider terminal")
  }
  require(!(await api.terminal.list()).some(terminal => terminal.id === "smoke-provider-terminal"), "Provider metadata must render without a daemon terminal record")
  await click("Run smoke terminal", () => conversation()!)
  const agentTerminal = () => conversation()?.querySelector<HTMLElement>("[data-agent-terminal]")
  await until(() => !!agentTerminal(), "Expanded ACP terminal viewer")
  // xterm defers painting while the terminal is outside the conversation viewport.
  agentTerminal()!.scrollIntoView({ block: "center" })
  await until(() => !!agentTerminal()?.querySelector('[data-connection="ended"]') && !!agentTerminal()?.querySelector(".xterm-rows")?.textContent?.includes("ACP_SMOKE_OUTPUT:终端"), "Read-only ACP terminal output over WebRTC")
  require(agentTerminal()!.querySelector(".lucide-bot") && agentTerminal()!.innerText.includes("Read only") && agentTerminal()!.innerText.includes("Process exited (7)"), "ACP terminal must have an Agent icon, read-only label, and exit status")
  require(agentTerminal()!.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")?.readOnly, "ACP xterm input must be disabled")
  require(!agentTerminal()!.querySelector('button[aria-label^="Hang up"]'), "ACP output must not offer user process control")
  const agentTerminals = (await api.terminal.list()).filter(terminal => terminal.kind === "acp")
  require(agentTerminals.length === 1 && agentTerminals[0]!.worktreeId === worktreeId && agentTerminals[0]!.status === "exited", "ACP terminal must retain its transcript and Session ownership after exit")
  const agentTerminalId = agentTerminals[0]!.id
  require(context.agentTerminalId === undefined || context.agentTerminalId === agentTerminalId, "Restart must retain the ACP terminal identity")
  const conversationEntries = conversation()!.querySelectorAll("[data-conversation-entry]").length
  if (context.phase === "restore") {
    agentTerminal()!.scrollIntoView({ block: "center" })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    console.info("deskfleet-agent-terminal-preview")
    await until(() => (window as unknown as { agentTerminalPreviewCaptured?: boolean }).agentTerminalPreviewCaptured === true, "ACP terminal screenshot captured")
    // Session-owned shells open below chat. ACP transcripts stay in their tool calls.
    const shells = async () => (await api.terminal.list()).filter(terminal => terminal.kind !== "acp")
    const shellTab = () => document.querySelector<HTMLElement>('[data-window-tab-id^="terminal:"]')
    const shellSurface = () => document.querySelector("[data-terminal-keypad-toggle]")?.closest("[data-terminal-surface]")
    const screen = () => [...(shellSurface()?.querySelectorAll(".xterm-rows > div") ?? [])].map(row => row.textContent?.trimEnd()).join("")
    await click("New terminal")
    await until(() => !!shellTab() && screen().trim().length > 0, "Session shell prompt")
    const running = await shells()
    require(running.length === 1 && running[0]!.worktreeId === worktreeId, "The Session shell must belong to the Session's Worktree")
    const shell = running[0]!
    const workspace = (await api.catalog.list()).workspaces.find(item => item.id === workspaceId)
    require(shell.cwd === workspace?.worktrees.find(item => item.id === worktreeId)?.directories[0]?.path, "The Session shell must start in its generated checkout")
    require(shellTab()!.dataset.windowTabId === `terminal:${shell.id}` && shellTab()!.querySelector(".lucide-square-terminal"), "The shell window must identify its interactive terminal")
    require(!document.querySelector(`[data-window-tab-id="terminal:${agentTerminalId}"]`) && !document.querySelector('aside a[href^="#/terminals/"]'), "ACP output stays inline and Session shells stay out of the sidebar")
    require(agentTerminal()!.querySelector('[data-connection="ended"]') && agentTerminal()!.querySelector(".xterm-rows")?.textContent?.includes("ACP_SMOKE_OUTPUT:终端"), "Opening a shell must preserve its independent inline ACP transcript")

    const command = api.platform === "win32" ? "echo DF_CWD:%CD%" : "printf 'DF_%s:%s\\n' CWD \"$(pwd -P)\""
    const clipboard = new DataTransfer()
    clipboard.setData("text/plain", command)
    const input = shellSurface()!.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!
    require(!input.readOnly, "The Session shell must accept input")
    input.dispatchEvent(new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true }))
    // Shells with bracketed paste treat a pasted newline as literal text.
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true, cancelable: true }))
    await until(() => screen().includes(`DF_CWD:${shell.cwd}`), "Shell reports its Session Worktree directory")

    document.querySelector<HTMLAnchorElement>('a[href="#/"]')!.click()
    await until(() => location.hash === "#/" && !shellTab(), "Leaving the Session shell")
    await openSession(sessionId!)
    await until(() => shellTab()?.dataset.windowTabId === `terminal:${shell.id}` && screen().includes(`DF_CWD:${shell.cwd}`), "Reattached Session shell with its buffered output")
    require((await shells()).length === 1, "Returning to the Session must reuse its existing shell")
    const closeShell = shellTab()!.querySelector<HTMLButtonElement>("button")
    require(closeShell, "The shell tab must support hangup")
    closeShell.click()
    // The tab disappears as soon as hangup starts, before the daemon removes the shell.
    await until(async () => !shellTab() && (await shells()).length === 0, "Closed Session shell")
    const remaining = await api.terminal.list()
    require(remaining.length === 1 && remaining[0]?.id === agentTerminalId, "Closing the shell must preserve the Agent transcript")
    await click("New terminal")
    await until(() => !!shellTab() && screen().trim().length > 0, "New Session shell after hangup")
    const recreated = await shells()
    require(recreated.length === 1 && recreated[0]!.id !== shell.id && recreated[0]!.worktreeId === worktreeId, "Reopening a shell must create exactly one new terminal in the same Session Worktree")
  }
  require(sessionId && workspaceId && worktreeId && providerId, "Session resource identities were missing")
  await expandConfiguration()
  require(selectedConfiguration("model") === "balanced", "The Session's selected model must survive history replay")
  require(configurationControl("agent")?.dataset.value === providerId && configurationControl("agent")?.textContent?.includes("Smoke Codex"), "The Session's configured provider must survive history replay")
  const permissionId = conversation()!.querySelector("[data-permission-id]")!.getAttribute("data-permission-id")!
  return { sessionId, workspaceId, worktreeId, providerId, permissionId, agentTerminalId, conversationEntries }
}

registerRendererScheme()
void app.whenReady().then(async () => {
  const argument = process.argv.find(value => value.startsWith("--agent-smoke-context="))
  if (!argument) throw new Error("Missing Agent smoke context")
  const context = JSON.parse(argument.slice("--agent-smoke-context=".length)) as AgentSmokeContext
  configureRendererPermissions()
  protocol.handle(RENDERER_SCHEME, async request => {
    if (request.method !== "GET") return new Response(null, { status: 405 })
    const path = resolveRendererResourcePath(request.url, context.rendererDirectory)
    return path ? net.fetch(pathToFileURL(path).toString()) : new Response(null, { status: 400 })
  })
  installSmokeMachine()
  const window = new BrowserWindow({
    show: false, width: 1280, height: 960,
    // The smoke inspects rendered xterm DOM rows; select that renderer consistently.
    webPreferences: { preload: context.preloadPath, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, offscreen: true, webgl: false, additionalArguments: ["--deskfleet-locale=en-US"] },
  })
  attachMainRenderer(window)
  let previewCaptured = false
  async function screenshot(path: string): Promise<void> {
    // Fresh offscreen paints support multiple previews without stalling the
    // hidden native-window compositor on Wayland.
    await new Promise(resolve => setTimeout(resolve, 250))
    const pixels = await new Promise<Buffer>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("Agent screenshot paint timed out")), 5_000)
      window.webContents.once("paint", (_event, _dirty, image) => { clearTimeout(timeout); resolve(image.toPNG()) })
      window.webContents.invalidate()
    })
    await writeFile(path, pixels)
    previewCaptured = true
  }
  window.webContents.on("console-message", event => {
    const previews: Record<string, [string, string]> = {
      "deskfleet-completion-preview": [context.completionScreenshotPath, "completionPreviewCaptured"],
      "deskfleet-elicitation-preview": [context.questionScreenshotPath, "elicitationPreviewCaptured"],
      "deskfleet-agent-terminal-preview": [context.screenshotPath, "agentTerminalPreviewCaptured"],
    }
    const preview = previews[event.message]
    if (!preview) return
    void (async () => {
      await screenshot(preview[0])
      await window.webContents.executeJavaScript(`window.${preview[1]} = true`)
    })().catch(error => process.send?.({ error: String(error) }))
  })
  window.webContents.on("render-process-gone", (_event, details) => process.send?.({ error: `Renderer exited: ${details.reason}` }))
  process.on("message", (message: { close?: boolean }) => { if (message.close) app.quit() })
  process.on("disconnect", () => app.quit())
  await window.loadURL(BUNDLED_RENDERER_URL)
  let result: AgentSmokeResult
  try {
    result = await window.webContents.executeJavaScript(`(${exerciseAgent.toString()})(${JSON.stringify(context)})`) as AgentSmokeResult
    const worktreeDirectory = await window.webContents.executeJavaScript(`window.deskfleet.catalog.list().then(snapshot => snapshot.workspaces.flatMap(workspace => workspace.worktrees).find(worktree => worktree.id === ${JSON.stringify(result.worktreeId)})?.directories[0]?.path)`) as string | undefined
    if (!worktreeDirectory) throw new Error("Session checkout directory was missing")
    if (context.phase === "create") {
      const longPatch = Array.from({ length: 100 }, (_, index) => `Smoke diff line ${index + 1}\n`).join("")
      await writeFile(join(worktreeDirectory, "README.md"), "Smoke staged baseline\n")
      await execute("git", ["-C", worktreeDirectory, "add", "--", "README.md"])
      await writeFile(join(worktreeDirectory, "README.md"), `Smoke diff first version\n${longPatch}`)
      await writeFile(join(worktreeDirectory, "new-file.txt"), "Smoke untracked file\n")
      await window.webContents.executeJavaScript(`(${exerciseGitChanges.toString()})("initial")`)
      // Preserve both the status letter and line counts: polling must fetch content, too.
      await writeFile(join(worktreeDirectory, "README.md"), `Smoke diff live version\n${longPatch}`)
      await window.webContents.executeJavaScript(`(${exerciseGitChanges.toString()})("live")`)
    } else {
      await window.webContents.executeJavaScript(`(${exerciseGitChanges.toString()})("restore")`)
    }
  } finally {
    if (!previewCaptured) await screenshot(context.screenshotPath)
  }
  process.send?.({ result })
}).catch(error => { process.send?.({ error: String(error) }); app.quit() })
