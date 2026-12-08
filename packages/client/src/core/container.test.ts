import { createContext, defineEventa, defineInvokeHandlers, defineInvokeEventa } from "@moeru/eventa"
import { defineKey, graph, invoke, peek, provide } from "injeca"
import { expect, test, vi } from "vitest"
import type { DeskfleetDesktopApi } from "../desktop-api.ts"
import { createClientContainer } from "./container.ts"
import { clientRawAdapterCoreKey } from "./keys.ts"
import { defineClientPlugin, pluginClientEventaKey, pluginStorageKey } from "../sdk/index.ts"
import { createMemoryStorage } from "../sdk/storage.ts"
import { clientHostEnvironmentSystemKey, defineSystemClientPlugin } from "../sdk/system/index.ts"

const stubApi = {
  platform: "linux",
  locale: "en-US",
} as unknown as DeskfleetDesktopApi

test("enforces two-tier isolate boundaries between system plugins and user-level plugins", async () => {
  const systemObserved: string[] = []
  const userObserved: string[] = []

  const systemPlugin = defineSystemClientPlugin("ports", container => {
    invoke(container, {
      dependsOn: { env: clientHostEnvironmentSystemKey },
      callback({ env }) {
        systemObserved.push(env.platform)
      },
    })
  })

  // Even if a user-level plugin obtains references to private core or system SDK keys,
  // injeca's `isolate` boundary prevents resolving them from ancestor containers.
  const blockedCoreProbe = defineClientPlugin("probe-core", container => {
    invoke(container, {
      dependsOn: { raw: clientRawAdapterCoreKey },
      callback() {
        userObserved.push("core-leaked")
      },
    })
  })

  const blockedSystemProbe = defineClientPlugin("probe-system", container => {
    invoke(container, {
      dependsOn: { env: clientHostEnvironmentSystemKey },
      callback() {
        userObserved.push("system-leaked")
      },
    })
  })

  const handle = createClientContainer({
    api: stubApi,
    plugins: [systemPlugin, blockedCoreProbe, blockedSystemProbe],
  })

  await handle.start()

  expect(systemObserved).toEqual(["linux"])
  expect(userObserved).toEqual([])
  expect(peek(handle.pluginContainers[1]!, clientRawAdapterCoreKey).kind).toBe("missing")
  expect(peek(handle.pluginContainers[2]!, clientHostEnvironmentSystemKey).kind).toBe("missing")

  await handle.dispose()
})

test("namespaces per-container Eventa channels and storage by pluginId and detaches listeners on stop", async () => {
  const eventaCtx = createContext()
  const storage = createMemoryStorage()
  const received: string[] = []

  const disposePing = defineInvokeHandlers(
    eventaCtx,
    { ping: defineInvokeEventa<string, [string]>("deskfleet:plugin:alpha-tool:ping") },
    { ping: ([message]) => `pong:${message}` },
  )

  let pingCall!: (message: string) => Promise<string>
  const alphaPlugin = defineClientPlugin("alpha-tool", container => {
    invoke(container, {
      dependsOn: { eventa: pluginClientEventaKey, store: pluginStorageKey },
      callback({ eventa, store }) {
        expect(eventa.prefix).toBe("deskfleet:plugin:alpha-tool")
        store.set("token", "alpha-value")
        pingCall = eventa.invoke<string, [string]>("ping")
        eventa.on<string>("push", payload => {
          received.push(payload)
        })
      },
    })
  })

  const betaPlugin = defineClientPlugin("beta-tool", container => {
    invoke(container, {
      dependsOn: { store: pluginStorageKey },
      callback({ store }) {
        expect(store.get("token")).toBeNull()
        store.set("token", "beta-value")
      },
    })
  })

  const handle = createClientContainer({
    api: stubApi,
    eventaContext: eventaCtx,
    storage,
    plugins: [alphaPlugin, betaPlugin],
  })

  await handle.start()

  expect(await pingCall("hello")).toBe("pong:hello")
  expect(storage.getItem("deskfleet.plugin.alpha-tool.token")).toBe("alpha-value")
  expect(storage.getItem("deskfleet.plugin.beta-tool.token")).toBe("beta-value")

  const pushEvent = defineEventa<string>("deskfleet:plugin:alpha-tool:push")
  await eventaCtx.emit(pushEvent, "first")
  expect(received).toEqual(["first"])

  await handle.stop()
  await eventaCtx.emit(pushEvent, "after-stop")
  expect(received).toEqual(["first"])

  disposePing.ping?.()
  await handle.dispose()
})

test("keeps capability-gated plugins pending without executing code when a required SDK key is absent", async () => {
  const capabilityKey = defineKey<{ ready: boolean }>("deskfleet:test:optional-capability", {
    exclusive: true,
  })
  const executed = vi.fn()

  const gatedPlugin = defineClientPlugin("web-preview", container => {
    provide(container, "deskfleet:plugin:web-preview:main", {
      dependsOn: { cap: capabilityKey },
      build({ dependsOn }) {
        executed(dependsOn.cap)
        return true
      },
    })
  })

  const withoutCapability = createClientContainer({
    api: { ...stubApi, platform: "web" },
    plugins: [gatedPlugin],
  })

  await withoutCapability.start()
  expect(executed).not.toHaveBeenCalled()
  const unit = graph(withoutCapability.container).units().find(entry => entry.key === "deskfleet:plugin:web-preview:main")
  expect(unit?.phase).toBe("pending")
  await withoutCapability.dispose()

  const providerPlugin = defineSystemClientPlugin("ports", container => {
    provide(container, capabilityKey, {
      visibility: "parent",
      build: () => ({ ready: true }),
    })
  })
  const withCapability = createClientContainer({
    api: stubApi,
    plugins: [providerPlugin, gatedPlugin],
  })

  await withCapability.start()
  expect(executed).toHaveBeenCalledExactlyOnceWith({ ready: true })
  await withCapability.dispose()
})
