import { createClientContainer } from "@deskfleet/client/core/container"
import { configureClient } from "@deskfleet/client/platform"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import { createPinia, disposePinia } from "pinia"
import { createApp, vaporInteropPlugin } from "vue"
import { createMemoryHistory, createRouter } from "vue-router"
import { configureDefaultUiShell, createUiShellContainer, provideUiShell } from "../../src/core/container.ts"
import type { BenchmarkOptions } from "./fixture.ts"
import "virtual:uno.css"
import "../../src/styles.css"

// The fixture exercises rendering only; no machine/account transport is connected.
const benchmarkApi = { platform: "linux", locale: "en-US" } as DeskfleetDesktopApi
const clientContainer = createClientContainer({ api: benchmarkApi, plugins: [] })
const benchmarkReady = clientContainer.start().then(async () => {
  configureClient(benchmarkApi, clientContainer)
  const uiShell = createUiShellContainer({ parent: clientContainer.container })
  await uiShell.start()
  configureDefaultUiShell(uiShell)
  const [{ default: Harness }, { i18n }] = await Promise.all([import("./Harness.vue"), import("../../src/i18n/index.ts")])
  const runConversationBenchmark = async (options: BenchmarkOptions | { scroll: "wheel"; turns: number } | { scroll: "gate"; turns: number; chunks: number; intervalMs: number }, keepMounted = false) => {
    const pinia = createPinia()
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { render: () => null } }] })
    const app = options.scroll === "wheel" ? createApp((await import("./WheelHistory.vue")).default, { turns: options.turns })
      : options.scroll === "gate" ? createApp((await import("./Gate.vue")).default, options)
      : createApp(Harness, { options })
    provideUiShell(app, uiShell)
    app.use(vaporInteropPlugin)
    app.use(pinia)
    app.use(router)
    app.use(i18n)
    if (options.scroll === "gate") {
      app.config.errorHandler = error => console.error(error instanceof Error ? error.stack : String(error))
    }
    await router.isReady()
    const started = performance.now()
    performance.mark("conversation-mount-start")
    const instance = app.mount("#app") as unknown as { run(started: number): Promise<unknown> }
    try { return await instance.run(started) }
    finally {
      // Electron samples the mounted renderer heap, then destroys this window.
      if (!keepMounted) { app.unmount(); disposePinia(pinia) }
    }
  }
  const runIsolatedMarkdownBenchmark = async (options: { renderer: "upstream" | "upstream-hook" | "deskfleet"; corpus: "prose" | "rich"; chunks: number; intervalMs: number; repeats?: number }) => {
    const { default: IsolatedMarkdown } = await import("./IsolatedMarkdown.vue")
    const pinia = createPinia()
    const app = createApp(IsolatedMarkdown, { options })
    provideUiShell(app, uiShell)
    app.use(vaporInteropPlugin)
    app.use(pinia)
    app.use(i18n)
    const started = performance.now()
    const instance = app.mount("#app") as unknown as { run(started: number): Promise<unknown> }
    try { return await instance.run(started) }
    finally { app.unmount(); disposePinia(pinia) }
  }
  Object.assign(window, { runConversationBenchmark, runIsolatedMarkdownBenchmark })
})
Object.assign(window, { benchmarkReady })
