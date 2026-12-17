import { client as platformClient } from "@deskfleet/client/platform"
import type { CentralApi } from "@deskfleet/client/central"
import type { McpServerConfig, McpServerInput, McpServerStatus } from "@deskfleet/client/mcp-servers"
import { flushPromises, mount } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test, vi } from "vitest"
import { accountSessionKey, createAccountSession } from "../../composables/useAccountSession.ts"
import { i18n } from "../../i18n/index.ts"
import { useFleetStore } from "../../stores/fleet.ts"
import { fakeCentral, machineFixture } from "../../test/central.ts"
import McpServersSettings from "./McpServersSettings.vue"
import { selectOption } from "../../test/controls.ts"

const originalTarget = platformClient.target
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
  platformClient.target = originalTarget
  vi.restoreAllMocks()
})
const server: McpServerConfig = { id: "server-1", name: "Repository tools", enabled: true, transport: "stdio", command: "C:\\tools\\mcp.exe", args: ["--root", "C:\\code"], env: { ACCESS_TOKEN: "test-token" } }
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

async function setup(initial: McpServerConfig[] = [], inspectStatus?: (serverId: string) => Promise<McpServerStatus>) {
  platformClient.target = { id: "machine-1", local: false }
  const fake = fakeCentral({ machines: [machineFixture("machine-1", "team-1", "Build machine")] })
  let servers = clone(initial)
  const inspect = vi.fn(async (serverId: string): Promise<McpServerStatus> => {
    if (inspectStatus) return inspectStatus(serverId)
    const current = servers.find(value => value.id === serverId)
    if (!current || !current.enabled) return { status: "disconnected", tools: [] }
    return { status: "connected", tools: [
      { name: "read_file", description: "Read a repository file" },
      { name: "search" },
    ] }
  })
  const rpc = vi.fn(async (_teamId: string, _machineId: string, method: string, params: unknown): Promise<unknown> => {
    if (method === "mcpServerList") return { revision: "1", servers: clone(servers) }
    if (method === "mcpServerCreate") {
      const created = { ...(params as { server: McpServerInput }).server, id: "server-new" }
      servers.push(created)
      return clone(created)
    }
    if (method === "mcpServerUpdate") {
      const { serverId, changes } = params as { serverId: string; changes: McpServerInput }
      const existing = servers.find(value => value.id === serverId)
      const detectedProtocol = changes.transport === "http" && !changes.protocol
        && existing?.transport === "http" && !existing.protocol && existing.url === changes.url
        ? existing.detectedProtocol : undefined
      const updated: McpServerConfig = changes.transport === "http"
        ? { ...changes, id: serverId, ...(detectedProtocol ? { detectedProtocol } : {}) }
        : { ...changes, id: serverId }
      servers = servers.map(value => value.id === serverId ? updated : value)
      return clone(updated)
    }
    if (method === "mcpServerRemove") {
      servers = servers.filter(value => value.id !== (params as { serverId: string }).serverId)
      return null
    }
    if (method === "mcpServerStatus") return inspect((params as { serverId: string }).serverId)
    throw new Error(`Unexpected method ${method}`)
  })
  fake.central.rpc = rpc as CentralApi["rpc"]
  const account = createAccountSession(fake.central)
  await flushPromises()
  const pinia = createPinia()
  setActivePinia(pinia)
  const fleet = useFleetStore()
  fleet.localDesktopTarget.online = true
  const wrapper = mount(McpServersSettings, { attachTo: document.body, global: { stubs: { teleport: { inheritAttrs: false, template: "<slot />" } }, plugins: [pinia, i18n], provide: { [accountSessionKey as symbol]: account } } })
  cleanup.push(() => { wrapper.unmount(); disposePinia(pinia); account.dispose() })
  await flushPromises()
  return { wrapper, rpc, account, inspect }
}

test("settings lists only user-configured servers", async () => {
  const { wrapper, rpc } = await setup([server])
  expect(wrapper.findAll("[data-mcp-server]")).toHaveLength(1)
  expect(wrapper.get('[data-mcp-server="server-1"]').text()).toContain("Repository tools")
  expect(wrapper.text()).not.toContain("deskfleet")
  expect(wrapper.text()).not.toContain("Always enabled")
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerList", {})
  await wrapper.get("[data-mcp-add]").trigger("click")
  await wrapper.get('[name="mcp-name"]').setValue("Deskfleet")
  await wrapper.get('[name="mcp-command"]').setValue("C:\\tools\\other.exe")
  expect(wrapper.get("[data-mcp-save]").attributes("disabled")).toBeDefined()
})

test("shows connection status and available tools without checking disabled servers", async () => {
  const disabled: McpServerConfig = { ...server, id: "server-2", name: "Disabled tools", enabled: false }
  const broken: McpServerConfig = { ...server, id: "server-3", name: "Broken tools" }
  const { wrapper, rpc, inspect } = await setup([server, disabled, broken], async serverId => {
    if (serverId === "server-3") return { status: "disconnected", tools: [], error: "Connection refused" }
    return { status: "connected", tools: [{ name: "read_file", title: "Read file", description: "Read a repository file" }, { name: "search" }] }
  })
  const connected = wrapper.get('[data-mcp-server="server-1"]')
  expect(connected.get('[data-mcp-status]').attributes("data-mcp-status")).toBe("connected")
  expect(connected.get('[data-mcp-status]').text()).toContain("Connected")
  expect(connected.text()).toContain("Available tools (2)")
  expect(connected.get('[data-mcp-tool="read_file"]').text()).toContain("Read file")
  expect(connected.get('[data-mcp-tool="read_file"]').text()).toContain("Read a repository file")
  expect(connected.get('[data-mcp-tool="search"]').text()).toContain("search")
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerStatus", { serverId: "server-1" })

  const disabledCard = wrapper.get('[data-mcp-server="server-2"]')
  expect(disabledCard.get('[data-mcp-status]').attributes("data-mcp-status")).toBe("disconnected")
  expect(disabledCard.get('[data-mcp-status]').text()).toContain("Disconnected")
  expect(disabledCard.find("[data-mcp-tool]").exists()).toBe(false)
  expect(inspect).not.toHaveBeenCalledWith("server-2")

  const brokenCard = wrapper.get('[data-mcp-server="server-3"]')
  expect(brokenCard.get('[data-mcp-status]').attributes("data-mcp-status")).toBe("disconnected")
  expect(brokenCard.text()).toContain("Disconnected")
  expect(brokenCard.text()).toContain("Connection refused")
  expect(brokenCard.find("[data-mcp-tool]").exists()).toBe(false)
})

test("rechecks a server's connection status when it is enabled or edited", async () => {
  const { wrapper, rpc, inspect } = await setup([{ ...server, enabled: false }])
  const card = () => wrapper.get('[data-mcp-server="server-1"]')
  expect(card().get('[data-mcp-status]').attributes("data-mcp-status")).toBe("disconnected")
  expect(inspect).not.toHaveBeenCalled()
  await card().get("[data-mcp-toggle]").trigger("click")
  await flushPromises()
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerUpdate", { serverId: "server-1", changes: expect.objectContaining({ enabled: true }) })
  expect(inspect).toHaveBeenCalledWith("server-1")
  expect(card().get('[data-mcp-status]').attributes("data-mcp-status")).toBe("connected")
  expect(card().find('[data-mcp-tool="search"]').exists()).toBe(true)
  await card().get("[data-mcp-edit]").trigger("click")
  await wrapper.get('[name="mcp-name"]').setValue("Renamed tools")
  await wrapper.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(inspect).toHaveBeenCalledTimes(2)
  expect(card().text()).toContain("Renamed tools")
  expect(card().get('[data-mcp-status]').attributes("data-mcp-status")).toBe("connected")
})

test("ignores a late status response after the server was disabled", async () => {
  let finish!: (status: McpServerStatus) => void
  const { wrapper } = await setup([server], () => new Promise<McpServerStatus>(resolve => { finish = resolve }))
  expect(wrapper.get('[data-mcp-server="server-1"] [data-mcp-status]').attributes("data-mcp-status")).toBe("loading")
  await wrapper.get('[data-mcp-server="server-1"] [data-mcp-toggle]').trigger("click")
  await flushPromises()
  finish({ status: "connected", tools: [{ name: "stale-tool" }] })
  await flushPromises()
  const card = wrapper.get('[data-mcp-server="server-1"]')
  expect(card.get('[data-mcp-status]').attributes("data-mcp-status")).toBe("disconnected")
  expect(card.find('[data-mcp-tool="stale-tool"]').exists()).toBe(false)
})

test("creates a stdio server with ordered arguments, empty arguments, and exact environment values", async () => {
  const { wrapper, rpc } = await setup()
  await wrapper.get("[data-mcp-add]").trigger("click")
  await wrapper.get('[name="mcp-name"]').setValue("Repository tools")
  await wrapper.get('[name="mcp-command"]').setValue("C:\\tools\\mcp.exe")
  await wrapper.get("[data-mcp-add-arg]").trigger("click")
  await wrapper.get('[name="mcp-argument-0"]').setValue("--root=C:\\My Code")
  await wrapper.get("[data-mcp-add-arg]").trigger("click")
  await wrapper.get("[data-mcp-add-pair]").trigger("click")
  await wrapper.get('[name="mcp-key-0"]').setValue("ACCESS_TOKEN")
  await wrapper.get('[name="mcp-value-0"]').setValue("token=with=equals")
  await wrapper.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerCreate", { server: {
    name: "Repository tools", enabled: true, transport: "stdio", command: "C:\\tools\\mcp.exe", args: ["--root=C:\\My Code", ""], env: { ACCESS_TOKEN: "token=with=equals" },
  } })
  expect(wrapper.find("[role=dialog]").exists()).toBe(false)
  expect(wrapper.get('[data-mcp-server="server-new"]').text()).toContain("Repository tools")
  expect(wrapper.text()).not.toContain("token=with=equals")
})

test("edits HTTP settings with auto-detection, optional SSE override in Advanced, and duplicate header rejection", async () => {
  const { wrapper, rpc } = await setup([{ id: "remote", name: "Remote tools", enabled: true, transport: "http", detectedProtocol: "streamable-http", url: "https://mcp.example.test/tools", headers: { Authorization: "Bearer test-token" } }])
  expect(wrapper.get('[data-mcp-server="remote"]').text()).toContain("HTTP · Streamable HTTP")
  // Toggling strips detectedProtocol so daemon input validation accepts the update.
  await wrapper.get('[data-mcp-server="remote"] [data-mcp-toggle]').trigger("click")
  await flushPromises()
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerUpdate", { serverId: "remote", changes: {
    name: "Remote tools", enabled: false, transport: "http", url: "https://mcp.example.test/tools", headers: { Authorization: "Bearer test-token" },
  } })
  await wrapper.get("[data-mcp-edit]").trigger("click")
  expect(wrapper.text()).toContain("Detected protocol: Streamable HTTP.")
  const advanced = wrapper.get("[data-mcp-advanced]").element as HTMLDetailsElement
  expect(advanced.open).toBe(false)
  advanced.open = true
  await wrapper.get("[data-mcp-advanced]").trigger("toggle")
  await wrapper.get('[name="mcp-url"]').setValue("https://mcp.example.test/changed")
  expect(advanced.open).toBe(true)
  expect(wrapper.text()).toContain("DeskFleet detects Streamable HTTP or SSE automatically.")
  await wrapper.get('[name="mcp-url"]').setValue("https://mcp.example.test/tools")
  expect(wrapper.text()).toContain("Detected protocol: Streamable HTTP.")
  await wrapper.get('[name="mcp-value-0"]').setValue("Bearer updated-token")
  expect(wrapper.text()).toContain("DeskFleet detects Streamable HTTP or SSE automatically.")
  expect(wrapper.text()).not.toContain("Detected protocol: Streamable HTTP.")
  await wrapper.get('[name="mcp-value-0"]').setValue("Bearer test-token")
  expect(wrapper.text()).toContain("Detected protocol: Streamable HTTP.")
  await selectOption(wrapper, '[role="combobox"][aria-label="HTTP protocol"]', "SSE (legacy)")
  expect(advanced.open).toBe(true)
  expect(wrapper.text()).toContain("Using fixed protocol: SSE.")
  expect(wrapper.text()).not.toContain("DeskFleet detects Streamable HTTP or SSE automatically.")
  advanced.open = false
  await wrapper.get("[data-mcp-advanced]").trigger("toggle")
  await wrapper.get("[data-mcp-add-pair]").trigger("click")
  expect(advanced.open).toBe(false)
  await wrapper.get('[name="mcp-key-1"]').setValue("authorization")
  await wrapper.get('[name="mcp-value-1"]').setValue("duplicate")
  await wrapper.get("[role=dialog] form").trigger("submit")
  expect(wrapper.get('[role="alert"]').text()).toContain("must be unique")
  expect(rpc.mock.calls.filter(([, , method]) => method === "mcpServerUpdate")).toHaveLength(1)
  await wrapper.get('button[aria-label="Remove entry 2"]').trigger("click")
  await wrapper.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(rpc).toHaveBeenLastCalledWith("team-1", "machine-1", "mcpServerUpdate", { serverId: "remote", changes: {
    name: "Remote tools", enabled: false, transport: "http", protocol: "sse", url: "https://mcp.example.test/tools", headers: { Authorization: "Bearer test-token" },
  } })
})

test("disable sends the complete config without its ID and built-in servers only show read-only details in developer mode", async () => {
  localStorage.removeItem("deskfleet.developer-mode")
  const builtInAuv: McpServerConfig = { id: "builtin-auv", builtIn: true, name: "auv", enabled: true, transport: "stdio", command: "/opt/auv/auv", args: ["mcp", "serve"], env: {} }
  const { wrapper, rpc } = await setup([builtInAuv, server])
  const auvCard = wrapper.get('[data-mcp-server="builtin-auv"]')
  expect(auvCard.find("[data-mcp-remove]").exists()).toBe(false)
  expect(auvCard.find("[data-mcp-edit]").exists()).toBe(false)
  await wrapper.get('[data-mcp-server="server-1"] [data-mcp-toggle]').trigger("click")
  await flushPromises()
  const { id, ...input } = server
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerUpdate", { serverId: id, changes: { ...input, enabled: false } })
  expect(wrapper.get('[data-mcp-server="server-1"] [data-mcp-toggle]').attributes("aria-checked")).toBe("false")
  localStorage.setItem("deskfleet.developer-mode", "true")
  window.dispatchEvent(new StorageEvent("storage", { key: "deskfleet.developer-mode", newValue: "true", storageArea: localStorage }))
  await flushPromises()
  await auvCard.get("[data-mcp-edit]").trigger("click")
  expect(wrapper.find("[data-mcp-save]").exists()).toBe(false)
  expect(wrapper.get('[name="mcp-command"]').attributes("disabled")).toBeDefined()
  localStorage.removeItem("deskfleet.developer-mode")
})

test("removal failures stay in the confirmation dialog and a successful retry removes only the extra server", async () => {
  const { wrapper, rpc } = await setup([server])
  await wrapper.get("[data-mcp-remove]").trigger("click")
  rpc.mockRejectedValueOnce(new Error("Machine disconnected"))
  await wrapper.get("[role=dialog] .ui-button-danger").trigger("click")
  await flushPromises()
  expect(wrapper.get("[role=dialog] [role=alert]").text()).toContain("Machine disconnected")
  expect(wrapper.find('[data-mcp-server="server-1"]').exists()).toBe(true)
  await wrapper.get("[role=dialog] .ui-button-danger").trigger("click")
  await flushPromises()
  expect(wrapper.find("[role=dialog]").exists()).toBe(false)
  expect(wrapper.find('[data-mcp-server="server-1"]').exists()).toBe(false)
  expect(wrapper.findAll("[data-mcp-server]")).toHaveLength(0)
})

test("losing the machine connection disables editing and saving an open form", async () => {
  const { wrapper, account, rpc } = await setup([server])
  await wrapper.get("[data-mcp-edit]").trigger("click")
  account.machines.value[0]!.online = false
  await flushPromises()
  expect(wrapper.get("[data-mcp-save]").attributes("disabled")).toBeDefined()
  expect(wrapper.get("[data-mcp-toggle]").attributes("disabled")).toBeDefined()
  await wrapper.get("[role=dialog] form").trigger("submit")
  expect(rpc.mock.calls.filter(([, , method]) => method === "mcpServerUpdate")).toHaveLength(0)
})


test("imports from a configured Agent and refreshes this machine's MCP list", async () => {
  vi.spyOn(platformClient.providers, "discoverMcpServers").mockResolvedValue({ supported: true, warnings: [], candidates: [
    { id: "import-tools", name: server.name, source: ".claude.json", scope: "user", server: { name: server.name, enabled: server.enabled, transport: "stdio", command: server.command, args: server.args, env: server.env } },
  ] })
  const { wrapper, rpc } = await setup()
  await wrapper.get("[data-mcp-import]").trigger("click")
  await flushPromises()
  expect(wrapper.get('[role="combobox"][aria-label="Source Agent"]').text()).toContain("Codex")
  expect(wrapper.find("[data-mcp-save]").exists()).toBe(false)
  await wrapper.get('[data-mcp-import-candidate="import-tools"] [role="checkbox"]').trigger("click")
  await wrapper.get("[data-mcp-import-selected]").trigger("click")
  await flushPromises()
  expect(rpc).toHaveBeenCalledWith("team-1", "machine-1", "mcpServerCreate", { server: expect.objectContaining({ name: "Repository tools" }) })
  expect(wrapper.get('[data-mcp-server="server-new"]').text()).toContain("Repository tools")
  expect(wrapper.text()).not.toContain("test-token")
})
