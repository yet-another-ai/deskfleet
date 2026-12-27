import { useWorkspaceAgentMode } from "../../services/workspace-agent-navigation.ts"
import { configureClient, getClient } from "@deskfleet/client/platform"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia } from "pinia"
import { effectScope } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import App from "../../App.vue"
import { createAccountSession } from "../../composables/useAccountSession.ts"
import { createMachineRuntimes, machineRuntimesKey } from "../../composables/useMachineRuntimes.ts"
import { router } from "../../router/index.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import { useMachineBatteriesStore } from "../../stores/machine-batteries.ts"
import { useOutlineAudioStore } from "../../stores/outline-audio.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import MachineSurface from "./MachineSurface.vue"

vi.mock("../../App.vue", () => ({ default: { render: () => null } }))
vi.mock("../../router/index.ts", async () => {
  const { createMemoryHistory, createRouter } = await import("vue-router")
  return { router: createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "new-session", component: { render: () => null } },
    { path: "/workspaces/:workspaceId?/agent", name: "workspace-agent", component: { render: () => null } },
    { path: "/projects/new", name: "new-project", component: { render: () => null } },
    { path: "/search", name: "search", component: { render: () => null } },
    { path: "/desktops", name: "remote-desktops", component: { render: () => null } },
    { path: "/machines/:machineId/control", name: "machine-control", component: { render: () => null } },
    { path: "/machines/:machineId/desktop", name: "machine-desktop", component: { render: () => null } },
    { path: "/sessions/:sessionId", name: "session", component: { render: () => null } },
    { path: "/schedules/:scheduleId?", name: "schedules", component: { render: () => null } },
  ] }) }
})

const cleanups: (() => void)[] = []
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup() })

async function fixture(initialPath = "/", deferReplace = initialPath === "/" || !initialPath.includes("?")) {
  await router.replace(initialPath)
  const first = machineFixture("m1", "team-1", "First", false)
  const fake = fakeCentral({ machines: [first, machineFixture("m2", "team-1", "Second", false)] })
  const session = createAccountSession(fake.central)
  await flushPromises()
  const state = createPinia()
  const scope = effectScope()
  const runtimes = scope.run(() => createMachineRuntimes(
    getClient(), session, useAppearanceStore(state), useOutlineAudioStore(state), useMachineBatteriesStore(state),
  ))!
  cleanups.push(() => { scope.stop(); session.dispose(); disposePinia(state) })
  const runtime = runtimes.open(first)
  const unmount = vi.fn()
  const mountRuntime = vi.spyOn(runtime, "mount").mockReturnValue(unmount)
  const disposeRuntime = vi.spyOn(runtime, "dispose")
  const navigation = Promise.withResolvers<void>()
  vi.spyOn(router, "isReady").mockResolvedValue()
  const replace = vi.spyOn(router, "replace")
  if (deferReplace) replace.mockReturnValue(navigation.promise)
  const view = mount(MachineSurface, {
    props: { session, machine: first },
    global: { plugins: [router], provide: { [machineRuntimesKey as symbol]: runtimes } },
  })
  cleanups.push(() => view.unmount())
  await flushPromises()
  if (deferReplace) {
    expect(replace).toHaveBeenCalledExactlyOnceWith("/")
    expect(mountRuntime).not.toHaveBeenCalled()
  }
  return { ...fake, first, session, runtimes, runtime, mountRuntime, disposeRuntime, unmount, navigation, view }
}

test.each(["/", "/sessions/30"])("mounts the current runtime only after unqualified route %s resets and settles", async initialPath => {
  const current = await fixture(initialPath, true)

  current.navigation.resolve()
  await flushPromises()

  expect(current.mountRuntime).toHaveBeenCalledExactlyOnceWith(App, current.view.element)
  expect(current.view.emitted("ready")).toEqual([["m1"]])
  current.view.unmount()
  expect(current.unmount).toHaveBeenCalledOnce()
})

test.each(["/sessions/30?entry=message-8&machine=m1", "/schedules/task-1?machine=m1"])("Back returns to the search query after opening machine-qualified result %s", async destination => {
  const searchPath = "/search?q=review&kind=chat"
  const current = await fixture(searchPath, false)
  await router.push(destination)
  await flushPromises()
  expect(router.currentRoute.value.fullPath).toBe(destination)
  expect(current.mountRuntime).toHaveBeenCalledExactlyOnceWith(App, current.view.element)

  router.back()
  await flushPromises()

  expect(router.currentRoute.value.fullPath).toBe(searchPath)
})

test("Back returns to the desktop overview after opening a display on another machine", async () => {
  const destination = "/machines/m1/desktop?display=2&connect=1"
  const current = await fixture("/desktops", false)
  await router.push(destination)
  await flushPromises()
  expect(router.currentRoute.value.fullPath).toBe(destination)
  expect(current.mountRuntime).toHaveBeenCalledExactlyOnceWith(App, current.view.element)
  router.back()
  await flushPromises()
  expect(router.currentRoute.value.fullPath).toBe("/desktops")
})

test("the desktop overview survives machine surface initialization", async () => {
  const current = await fixture("/desktops", false)
  expect(router.currentRoute.value.fullPath).toBe("/desktops")
  expect(current.mountRuntime).toHaveBeenCalledExactlyOnceWith(App, current.view.element)
})

test.each(["team", "account", "roster"] as const)("does not mount a runtime released by the %s while navigation is pending", async reason => {
  const current = await fixture()
  if (reason === "team") await current.session.selectTeam("team-2")
  else if (reason === "account") {
    current.central.status.mockResolvedValue({
      serverUrl: "https://fleet.example", siteAdmin: false,
      user: { id: "user-3", name: "Grace", email: "grace@example.test" },
    })
    await current.session.reload()
    expect(current.session.machineId.value).toBe("m1")
  } else await current.session.removeMachine("m1")
  await flushPromises()
  expect(current.disposeRuntime).toHaveBeenCalledOnce()
  expect(current.runtimes.opened.has("m1")).toBe(false)

  current.navigation.resolve()
  await flushPromises()

  expect(current.mountRuntime).not.toHaveBeenCalled()
  expect(current.view.emitted("ready")).toBeUndefined()
})

test("does not mount the previous runtime when the same machine has a replacement", async () => {
  const current = await fixture("/sessions/30", true)
  current.session.account.value = {
    ...current.session.account.value,
    user: { id: "user-3", name: "Grace", email: "grace@example.test" },
  }
  const replacement = current.runtimes.open(current.first)
  expect(replacement).not.toBe(current.runtime)
  expect(current.session.machineId.value).toBe("m1")

  current.navigation.resolve()
  await flushPromises()

  expect(current.runtimes.opened.get("m1")).toBe(replacement)
  expect(current.mountRuntime).not.toHaveBeenCalled()
  expect(current.view.emitted("ready")).toBeUndefined()
})

test("does not mount a retained runtime after another machine is selected during navigation", async () => {
  const current = await fixture()
  current.session.selectMachine("m2")

  current.navigation.resolve()
  await flushPromises()

  expect(current.runtimes.opened.get("m1")).toBe(current.runtime)
  expect(current.disposeRuntime).not.toHaveBeenCalled()
  expect(current.mountRuntime).not.toHaveBeenCalled()
  expect(current.view.emitted("ready")).toBeUndefined()
})

test("reloading a PC project with the same ID selects the PC before any wrong runtime mounts", async () => {
  useWorkspaceAgentMode().value = true
  const path = "/workspaces/17/agent?machine=m2&team=team-1"
  const current = await fixture(path, false)
  expect(current.session.machineId.value).toBe("m2")
  expect(router.currentRoute.value.fullPath).toBe(path)
  expect(current.mountRuntime).not.toHaveBeenCalled()
})

test("a Worker history link for a different team cannot open the selected machine's equal ID", async () => {
  useWorkspaceAgentMode().value = true
  const current = await fixture("/desktops", false)
  await router.push("/sessions/17?superMachine=m1&team=other")
  expect(router.currentRoute.value.name).toBe("workspace-agent")
  expect(router.currentRoute.value.query).toEqual({ machine: "m1", team: "other" })
  expect(current.session.machineId.value).toBe("m1")
})

test("workspace-scoped window mounts runtime without touching global client before runtime injection", async () => {
  const savedClient = getClient()
  const { catalog: _c, filesystem: _f, desktop: _d, terminal: _t, agent: _a, providers: _p, system: _s, ...hostOnly } = savedClient
  window.location.hash = "#/?window=workspace&team=team-1&machine=m1&workspaceId=ws-2"
  cleanups.push(() => {
    window.location.hash = ""
    configureClient(savedClient)
  })
  const current = await fixture("/?window=workspace&team=team-1&machine=m1&workspaceId=ws-2", false)
  // Simulate AccountShell where global host has no machine client attached
  configureClient(hostOnly)
  const secondView = mount(MachineSurface, {
    props: { session: current.session, machine: current.first },
    global: {
      plugins: [router],
      provide: { [machineRuntimesKey as symbol]: current.runtimes },
    },
  })
  cleanups.push(() => secondView.unmount())
  await flushPromises()
  expect(current.mountRuntime).toHaveBeenCalledTimes(2)
})

test("mobile chromeless scenes mount App before stripping window query so layout can capture scope", async () => {
  const savedClient = getClient()
  configureClient({ ...savedClient, mobile: true })
  const path = "/sessions/30?window=chromeless&team=team-1&machine=m1"
  window.location.hash = `#${path}`
  cleanups.push(() => {
    window.location.hash = ""
    configureClient(savedClient)
  })

  const current = await fixture(path, false)
  expect(current.mountRuntime).toHaveBeenCalledExactlyOnceWith(App, current.view.element)
  expect(router.currentRoute.value.fullPath).toBe("/sessions/30")
  expect(router.currentRoute.value.query.window).toBeUndefined()

  const mountOrder = current.mountRuntime.mock.invocationCallOrder[0]!
  const stripCall = vi.mocked(router.replace).mock.calls.findIndex(call => {
    const target = call[0]
    return typeof target === "object" && target !== null && "path" in target && target.path === "/sessions/30"
  })
  expect(stripCall).toBeGreaterThanOrEqual(0)
  const stripOrder = vi.mocked(router.replace).mock.invocationCallOrder[stripCall]!
  expect(mountOrder).toBeLessThan(stripOrder)
})

afterEach(() => { useWorkspaceAgentMode().value = false })
