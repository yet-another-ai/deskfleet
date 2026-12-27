import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { h, ref } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { accountSessionKey } from "../../composables/useAccountSession.ts"
import { HIDDEN_WORKSPACES_STORAGE_KEY, useHiddenWorkspaces } from "../../composables/useHiddenWorkspaces.ts"
import { i18n } from "../../i18n/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import WorkspaceContextMenu from "./WorkspaceContextMenu.vue"

const cleanup: (() => void)[] = []
afterEach(async () => {
  for (const stop of cleanup.splice(0)) stop()
  localStorage.removeItem(HIDDEN_WORKSPACES_STORAGE_KEY)
  i18n.global.locale.value = "en-US"
  await flushPromises()
})
const page = () => new DOMWrapper(document.body)
const menuItem = (label: string) => page().findAll('[role="menuitem"]').find(item => item.text() === label)!

async function setup(disabled = false, selectedMachine = "local-daemon") {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore()
  const update = vi.spyOn(fleet, "updateWorkspace").mockResolvedValue()
  const remove = vi.spyOn(fleet, "deleteWorkspace").mockResolvedValue()
  const router = createRouter({ history: createMemoryHistory(), routes: [
    { path: "/", name: "new-session", component: {} },
    { path: "/sessions/:sessionId", name: "session", component: {} },
  ] })
  await router.push("/")
  const wrapper = mount(WorkspaceContextMenu, {
    attachTo: document.body,
    props: { workspaceId: "workspace", machineId: "local-daemon", name: "Project", directories: [{ path: "/code/project" }], disabled },
    slots: { default: () => h("button", { type: "button" }, "Project") },
    global: { plugins: [pinia, router, i18n], provide: { [accountSessionKey as symbol]: { machineId: ref(selectedMachine) } } },
  })
  cleanup.push(() => { wrapper.unmount(); disposePinia(pinia) })
  return { wrapper, update, remove, fleet, router }
}

async function openMenu(wrapper: VueWrapper): Promise<void> {
  await wrapper.get("button").trigger("contextmenu", { button: 2, clientX: 24, clientY: 48 }); await flushPromises()
}

test("right-click prevents the native menu and opens workspace management at the pointer", async () => {
  const { wrapper } = await setup()
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 144, clientY: 96 })
  wrapper.get("button").element.dispatchEvent(event)
  await flushPromises()
  expect(event.defaultPrevented).toBe(true)
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Edit workspace", "Hide workspace", "Delete workspace"])
  // Sync open skips Reka's handleOpen; Content must receive a virtual anchor at the click.
  const exposed = wrapper.vm as unknown as { cursor?: { x: number; y: number }; pointerReference?: { getBoundingClientRect(): DOMRect } }
  expect(exposed.cursor).toEqual({ x: 144, y: 96 })
  expect(exposed.pointerReference?.getBoundingClientRect()).toMatchObject({ left: 144, top: 96, right: 144, bottom: 96 })
})

test("keyboard open keeps the trigger anchor instead of a stale pointer", async () => {
  const { wrapper } = await setup()
  wrapper.get("button").element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 144, clientY: 96 }))
  await flushPromises()
  await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
  const row = wrapper.get("button")
  row.element.focus()
  await row.trigger("keydown", { key: "F10", shiftKey: true }); await flushPromises()
  const exposed = wrapper.vm as unknown as { cursor?: { x: number; y: number }; pointerReference?: unknown }
  expect(exposed.cursor).toBeUndefined()
  expect(exposed.pointerReference).toBeNull()
  expect(page().find('[role="menu"]').exists()).toBe(true)
})

test("keyboard workspace management edits the clicked workspace and restores row focus", async () => {
  const { wrapper, update } = await setup()
  const row = wrapper.get("button")
  row.element.focus()
  await row.trigger("keydown", { key: "F10", shiftKey: true }); await flushPromises()
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Open in new window", "Edit workspace", "Hide workspace", "Delete workspace"])
  await menuItem("Edit workspace").trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  await dialog.get('input[name="workspace-name"]').setValue("Renamed")
  await dialog.get("form").trigger("submit"); await flushPromises()
  expect(update).toHaveBeenCalledExactlyOnceWith("workspace", "Renamed", [{ path: "/code/project" }])
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  await vi.waitFor(() => expect(document.activeElement).toBe(row.element))
})

test("a pending edit projects only the name and a rejected edit cannot overwrite a newer draft or trust", async () => {
  const { wrapper, update } = await setup()
  const edits = useCatalogEditsStore()
  const slow = Promise.withResolvers<void>()
  update.mockReturnValueOnce(slow.promise)
  await openMenu(wrapper)
  await menuItem("Edit workspace").trigger("click"); await flushPromises()
  await page().get('input[name="workspace-name"]').setValue("First")
  await page().get('form').trigger("submit"); await flushPromises()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(edits.pendingWorkspaceName("workspace")).toBe("First")
  await openMenu(wrapper)
  expect(menuItem("Delete workspace").attributes("data-disabled")).toBeDefined()
  await menuItem("Edit workspace").trigger("click"); await flushPromises()
  await page().get('input[name="workspace-name"]').setValue("Second")
  await page().get('form').trigger("submit")
  expect(update).toHaveBeenCalledOnce()
  await wrapper.setProps({ trusted: true })
  slow.reject(new Error("Write failed")); await flushPromises()
  expect(edits.pendingWorkspaceName("workspace")).toBeUndefined()
  expect(page().get('[role="alert"]').text()).toBe("Write failed")
  await page().get('form').trigger("submit"); await flushPromises()
  expect(update).toHaveBeenLastCalledWith("workspace", "Second", [{ path: "/code/project" }])
})

test("a workspace with sessions asks to delete those sessions too", async () => {
  const { wrapper, remove, fleet } = await setup()
  vi.spyOn(fleet, "findWorkspace").mockReturnValue({
    machine: { id: "local-daemon", name: "host", local: true, online: true, desktop: false, sessions: [], terminals: [], workspaces: [] },
    workspace: {
      id: "workspace", name: "Project", directories: [], terminals: [],
      sessions: [
        { id: "active", title: "Active chat", archiveState: "active" },
        { id: "archived", title: "Old chat", archiveState: "archived" },
      ],
    },
  })
  await openMenu(wrapper)
  await menuItem("Delete workspace").trigger("click"); await flushPromises()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.text()).toContain("2 sessions")
  expect(dialog.text()).toContain("archived")
  expect(dialog.text()).not.toContain("Confirm deletion")
  await dialog.get(".ui-button-danger").trigger("click"); await flushPromises()
  expect(remove).toHaveBeenCalledExactlyOnceWith("workspace", { deleteSessions: true })
})

test("deletion requires confirmation and retains a failed attempt for retry", async () => {
  const { wrapper, remove } = await setup()
  remove.mockRejectedValueOnce(new Error("Workspace is still in use"))
  await openMenu(wrapper)
  await menuItem("Delete workspace").trigger("click"); await flushPromises()
  expect(remove).not.toHaveBeenCalled()
  const dialog = page().get('[role="dialog"]')
  expect(dialog.text()).toContain("Project")
  await dialog.get(".ui-button-danger").trigger("click"); await flushPromises()
  expect(remove).toHaveBeenCalledExactlyOnceWith("workspace")
  expect(dialog.get('[role="alert"]').text()).toBe("Workspace is still in use")
  await dialog.get(".ui-button-danger").trigger("click"); await flushPromises()
  expect(remove).toHaveBeenCalledTimes(2)
  expect(page().find('[role="dialog"]').exists()).toBe(false)
})

test("unavailable workspace management remains disabled while hiding stays available", async () => {
  const { wrapper, update, remove } = await setup(true)
  await openMenu(wrapper)
  expect(menuItem("Hide workspace").attributes("data-disabled")).toBeUndefined()
  for (const item of [menuItem("Edit workspace"), menuItem("Delete workspace")]) {
    expect(item.attributes("data-disabled")).toBeDefined()
    await item.trigger("click")
  }
  await flushPromises()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(update).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  await menuItem("Hide workspace").trigger("click"); await flushPromises()
  expect(useHiddenWorkspaces().isHidden("local-daemon", "workspace")).toBe(true)
})

test("hiding and unhiding toggle local sidebar visibility without mutating catalog or navigating", async () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const { wrapper, update, remove, router } = await setup()
  await router.push({ name: "session", params: { sessionId: "session" } })
  await openMenu(wrapper)
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["在新窗口中打开", "编辑工作区", "隐藏工作区", "删除工作区"])
  await menuItem("隐藏工作区").trigger("click"); await flushPromises()
  expect(useHiddenWorkspaces().isHidden("local-daemon", "workspace")).toBe(true)
  expect(update).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
  expect(page().find('[role="dialog"]').exists()).toBe(false)
  expect(router.currentRoute.value.fullPath).toBe("/sessions/session")

  await openMenu(wrapper)
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["在新窗口中打开", "编辑工作区", "取消隐藏", "删除工作区"])
  await menuItem("取消隐藏").trigger("click"); await flushPromises()
  expect(useHiddenWorkspaces().isHidden("local-daemon", "workspace")).toBe(false)
  expect(update).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
})

test.each(["local-daemon", "other-machine"])("deletion redirects only for the selected owning machine (%s)", async selectedMachine => {
  const { wrapper, fleet, router } = await setup(false, selectedMachine)
  vi.spyOn(fleet, "findSession").mockReturnValue({
    machine: { id: "local-daemon", name: "host", local: true, online: true, desktop: false, sessions: [], terminals: [], workspaces: [] },
    workspace: { id: "workspace", name: "Project", directories: [], sessions: [], terminals: [] },
    session: { id: "session" },
  })
  await router.push({ name: "session", params: { sessionId: "session" } })
  await openMenu(wrapper)
  await menuItem("Delete workspace").trigger("click"); await flushPromises()
  await page().get('[role="dialog"] .ui-button-danger').trigger("click"); await flushPromises()
  expect(router.currentRoute.value.name).toBe(selectedMachine === "local-daemon" ? "new-session" : "session")
})

test("open in new window launches a workspace-scoped window", async () => {
  const openSpy = vi.spyOn(window, "open").mockReturnValue(null)
  cleanup.push(() => openSpy.mockRestore())
  const { wrapper } = await setup()
  await openMenu(wrapper)
  await menuItem("Open in new window").trigger("click"); await flushPromises()
  expect(openSpy).toHaveBeenCalledExactlyOnceWith(
    `${window.location.origin}${window.location.pathname}#/?window=workspace&machine=local-daemon&workspaceId=workspace`,
    "_blank",
    "popup,width=1280,height=820",
  )
})
