import { HttpCentralClient } from "@deskfleet/client/http-central"
import { configureClient, getClient } from "@deskfleet/client/platform"
import { remoteMachineClient } from "@deskfleet/client/remote"
import { createPinia, setActivePinia } from "pinia"
import { expect, test, vi } from "vitest"
import { useFleetStore } from "./fleet.ts"

// sync:chaos supplies a disposable localhost account. The first target
// read after mounting fails after inventory has already granted writes.
const fixture = process.env.DESKFLEET_CHAOS_FLEET
test.runIf(fixture)("online registrations recover catalog writes within five seconds", async ({ onTestFinished }) => {
  const { serverUrl, token, team, machineIds } = JSON.parse(fixture!)
  expect(new URL(serverUrl).hostname).toBe("localhost")
  // The renderer suite rejects network access by default. Use the real
  // fetch implementation with the fixture as this window's origin.
  vi.unstubAllGlobals()
  const browser = Reflect.get(window, "happyDOM")
  const previousUrl = location.href
  browser.setURL(serverUrl)
  onTestFinished(() => browser.setURL(previousUrl))
  const client = new HttpCentralClient({
    account: { serverUrl, token }, persist: async () => {}, authorize: async () => {},
  })
  const host = getClient()
  onTestFinished(async () => { configureClient(host); await client.dispose() })
  await new Promise<void>(resolve => client.onEvent(event => {
    if (event.type === "connection" && event.connected) resolve()
  }))
  const roster = await client.machines(team)
  expect(roster.map(machine => machine.id).sort()).toEqual(machineIds.sort())
  for (const machine of roster) {
    setActivePinia(createPinia())
    const remote = remoteMachineClient(host, client, machine)
    configureClient(remote.api)
    const store = useFleetStore()
    try {
      await store.refreshLocal()
      expect(store.canManageCatalog).toBe(true)
      const target = vi.spyOn(remote.api.desktop, "target").mockRejectedValueOnce(new Error("Interrupted roster"))
      await store.refreshLocalDesktop({ background: true })
      expect(store.canManageCatalog).toBe(false)
      await vi.waitFor(() => expect(store.canManageCatalog).toBe(true), { timeout: 5000 })
      expect(target).toHaveBeenCalledTimes(2)
    } finally { store.$dispose(); remote.dispose() }
  }
}, 20_000)
