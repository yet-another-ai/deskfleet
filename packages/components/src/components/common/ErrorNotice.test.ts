import { mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { RelayDeniedReason } from "@deskfleet/client/relay"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { platformClientKey, usePlatformClient } from "../../composables/usePlatformClient.ts"
import { i18n } from "../../i18n/index.ts"
import ErrorNotice from "./ErrorNotice.vue"

let wrapper: VueWrapper | undefined
afterEach(() => { wrapper?.unmount(); i18n.global.locale.value = "en-US" })

function render(props: InstanceType<typeof ErrorNotice>["$props"], account?: Pick<AccountSession, "openSettings">, options?: { mobile?: boolean }) {
  const host = { ...usePlatformClient(), ...(options?.mobile ? { mobile: true } : {}) }
  wrapper = mount(ErrorNotice, { props, global: { plugins: [i18n], provide: { [platformClientKey as symbol]: host, ...(account ? { [accountSessionKey as symbol]: account } : {}) } } })
  return wrapper
}

test("keeps raw diagnostics inside an initially collapsed disclosure", async () => {
  const view = render({ error: new Error("Capture failed\nDXGI_ERROR_ACCESS_LOST"), title: "Could not connect", description: "Unlock the machine and try again." })
  expect(view.get('[role="alert"]').text()).toContain("Could not connect")
  expect(view.get('[role="alert"]').classes()).toContain("select-text")
  expect(view.get("details").element.open).toBe(false)
  expect(view.get("pre").text()).toBe("Capture failed\nDXGI_ERROR_ACCESS_LOST")
  await view.get("summary").trigger("click")
  expect(view.get("details").element.open).toBe(true)
  expect(view.find("[data-error-notice-copy]").exists()).toBe(true)
  await view.get("summary").trigger("click")
  expect(view.get("details").element.open).toBe(false)
})

test("copies diagnostic details from the disclosure", async () => {
  const writeText = vi.fn(async () => undefined)
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } })
  const view = render({ error: new Error("stack trace"), detailsOpen: true })
  await view.get("[data-error-notice-copy]").trigger("click")
  expect(writeText).toHaveBeenCalledWith("stack trace")
})

test("renders an unknown object as plain text and never as HTML", () => {
  const view = render({ error: { message: '<img src=x onerror="alert(1)">\n<em>failure</em>' } })
  expect(view.get('[role="alert"]').text()).toContain("Something went wrong")
  expect(view.find("img").exists()).toBe(false)
  expect(view.find("em").exists()).toBe(false)
  expect(view.get("pre").text()).toContain('<img src=x onerror="alert(1)">')
})

test.each(["free_plan", "turn_quota_exhausted"] as RelayDeniedReason[])("offers billing for %s and opens the selected Team's plans", async reason => {
  const openSettings = vi.fn()
  const view = render({ error: "Original connection failure", relayDeniedReason: reason, description: "Unlock the machine." }, { openSettings })
  expect(view.text()).not.toContain("Unlock the machine.")
  expect(view.get("button").text()).toBe("View billing")
  await view.get("button").trigger("click")
  expect(openSettings).toHaveBeenCalledExactlyOnceWith("plans")
})

test("a metering outage suggests trying again without offering billing", () => {
  const view = render({ relayDeniedReason: "metering_unavailable" }, { openSettings: vi.fn() })
  expect(view.text()).toContain("Relay connections are temporarily unavailable")
  expect(view.find("button").exists()).toBe(false)
  expect(view.find("details").exists()).toBe(false)
})

test("a local-only client does not offer an unavailable billing action", () => {
  const view = render({ relayDeniedReason: "turn_quota_exhausted" })
  expect(view.find("button").exists()).toBe(false)
})

test.each(["free_plan", "turn_quota_exhausted"] as RelayDeniedReason[])("mobile hides billing actions and plan mentions for %s", reason => {
  const view = render({ relayDeniedReason: reason }, { openSettings: vi.fn() }, { mobile: true })
  expect(view.find("button").exists()).toBe(false)
  expect(view.text()).not.toMatch(/Free plan|View billing|compare plans/i)
})

test("an uncertain operation can suppress failure and retry advice", () => {
  const view = render({ error: "Failed to fetch", title: "Check the operation result", description: "" })
  expect(view.get('[role="alert"]').text()).toContain("Check the operation result")
  expect(view.text()).not.toContain(i18n.global.t("errors.network.description"))
  expect(view.get("pre").text()).toBe("Failed to fetch")
})

test("localizes the summary and details control", () => {
  i18n.global.locale.value = "zh-cmn-Hans-CN"
  const view = render({ error: "Failed to fetch" })
  expect(view.text()).toContain("无法连接到服务器")
  expect(view.get("summary").text()).toBe("技术详情")
})

test("displays detailed JSON-RPC error diagnostics and redacts sensitive tokens", () => {
  const view = render({
    error: {
      code: -32603,
      message: "Internal error",
      data: {
        details: "mcp-client(HomeAssistant): failed with Authorization: Bearer secret-ha-token",
      },
    },
  })
  expect(view.get("details").element.open).toBe(false)
  const detailsText = view.get("pre").text()
  expect(detailsText).toContain("Internal error: mcp-client(HomeAssistant): failed with Authorization: [REDACTED]")
  expect(detailsText).not.toContain("secret-ha-token")
})

test("can expand diagnostics by default and be dismissed", async () => {
  const view = render({ error: new Error("Peer handshake timed out"), detailsOpen: true, dismissible: true })
  expect(view.get("details").element.open).toBe(true)
  expect(view.get("pre").text()).toBe("Peer handshake timed out")
  await view.get("[data-error-notice-close]").trigger("click")
  expect(view.emitted("close")).toHaveLength(1)
})
