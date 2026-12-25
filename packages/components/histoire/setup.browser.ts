import { bootstrapClientContainer, bootstrapClientReady } from "./bootstrap-platform.ts"
import { defineSetupVue3 } from "@histoire/plugin-vue"
import { disposePinia } from "pinia"
import { vaporInteropPlugin } from "vue"
import { i18n } from "../src/i18n/index.ts"
import { nativeDragPolicy } from "../src/vue-plugins/native-drag.ts"
import { loadProviderIcons } from "../src/services/provider-icons.ts"
import { configureDefaultUiShell, createUiShellContainer, provideUiShell } from "../src/core/container.ts"
import { christmasUiPlugin } from "../src/plugins/christmas/plugin.ts"
import { createSeededStoryState, createStoryRouter } from "./fixtures.ts"
import "virtual:uno.css"
import "../src/styles.css"

await bootstrapClientReady
const uiShell = createUiShellContainer({
  parent: bootstrapClientContainer.container,
  plugins: [christmasUiPlugin],
})
await uiShell.start()
configureDefaultUiShell(uiShell)
void loadProviderIcons()

export const setupVue3 = defineSetupVue3(({ app, story, onDarkChange }) => {
  // Isolate Pinia and router per mounted Vue app so ephemeral mounts (such as
  // Histoire's `tests.collect` pass on variant focus) cannot mutate or clean up
  // the live preview's stores on unmount.
  const state = createSeededStoryState()
  const router = createStoryRouter()
  let unmounted = false

  provideUiShell(app, uiShell)
  app.use(nativeDragPolicy)
  app.use(vaporInteropPlugin)
  app.use(state.pinia)
  app.use(router)
  app.use(i18n)
  for (const symbol of Object.getOwnPropertySymbols(state.provideMap)) {
    app.provide(symbol, (state.provideMap as Record<symbol, unknown>)[symbol])
  }

  const layout = (story?.meta as { layout?: string } | undefined)?.layout
  document.body.className = layout === "fullscreen" ? "text-ui-text" : "text-ui-text p-4"

  onDarkChange((dark) => {
    if (unmounted) return
    document.documentElement.style.colorScheme = dark ? "dark" : "light"
    state.appearance.settings.theme = dark ? "dark" : "light"
    document.documentElement.dataset.theme = dark ? "dark" : "light"
  })

  app.onUnmount(() => {
    unmounted = true
    state.accountSession.dispose()
    disposePinia(state.pinia)
  })
})
