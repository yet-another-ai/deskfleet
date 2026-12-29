import { mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test } from "vitest"
import { createMemoryHistory, createRouter } from "vue-router"
import { i18n } from "../../i18n/index.ts"
import { useLayoutStore } from "../../stores/layout.ts"
import PaneHeader from "./PaneHeader.vue"

let view: VueWrapper | undefined
let pinia: ReturnType<typeof createPinia> | undefined

afterEach(() => {
  view?.unmount(); view = undefined
  if (pinia) { disposePinia(pinia); pinia = undefined }
})

test("desktop pane header keeps the sidebar toggle while the sidebar is open", async () => {
  pinia = createPinia()
  setActivePinia(pinia)
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: { template: "<div />" } }] })
  await router.push("/")
  const layout = useLayoutStore()
  layout.sidebarOpen = true
  view = mount(PaneHeader, {
    slots: { default: "Search" },
    global: { plugins: [pinia, router, i18n] },
  })
  expect(view.find('[aria-label="Hide sidebar"]').exists()).toBe(true)
  expect(view.find('[aria-label="Back"]').exists()).toBe(true)
})
