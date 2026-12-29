import type { DesktopMediaApi } from "@deskfleet/client/desktop-media"
import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, type Pinia } from "pinia"
import { afterEach, beforeEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { APPEARANCE_STORAGE_KEY, useAppearanceStore } from "../../stores/appearance.ts"
import { deferred, mockDesktopApi, stubPreviewVisibility, stubWebRtc, TestPeer } from "../../test/desktop-media.ts"
import DesktopPreviewCard from "./DesktopPreviewCard.vue"

let wrapper: VueWrapper | undefined
let pinia: Pinia

beforeEach(() => {
  stubWebRtc()
  pinia = createPinia()
  localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  i18n.global.locale.value = "en-US"
})
afterEach(async () => {
  wrapper?.unmount()
  wrapper = undefined
  disposePinia(pinia)
  await flushPromises()
  localStorage.removeItem(APPEARANCE_STORAGE_KEY)
  i18n.global.locale.value = "en-US"
  vi.unstubAllGlobals()
})

async function setup(openNative?: DesktopMediaApi["openNative"], supported = true) {
  const mock = mockDesktopApi()
  const { preview, ...desktop } = mock.api
  const api: DesktopMediaApi = { ...desktop, ...(supported ? { preview } : {}), ...(openNative ? { openNative } : {}) }
  wrapper = mount(DesktopPreviewCard, {
    props: {
      api, display: { id: 65539, width: 1920, height: 1080, refreshRateHz: 60, codecs: ["h264"] },
      displayIndex: 1, machineName: "Build host", active: false,
    },
    global: { plugins: [pinia, i18n] },
  })
  await flushPromises()
  return { ...mock, open: wrapper.get("button") }
}

test("subscribes only in view, releases replaced JPEGs and ignores late frames after scrolling away", async () => {
  const setVisible = stubPreviewVisibility(false)
  const create = vi.spyOn(URL, "createObjectURL").mockReturnValueOnce("blob:first").mockReturnValueOnce("blob:second")
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {})
  const { api, open, unsubscribe } = await setup()
  await wrapper!.setProps({ active: true })
  expect(api.preview).not.toHaveBeenCalled()
  setVisible(open.element, true)
  await flushPromises()
  const [id, frame] = api.preview.mock.calls[0]!
  expect(id).toBe(65539)
  frame(new Uint8Array([1, 2]))
  await flushPromises()
  expect(create.mock.calls[0]![0]).toMatchObject({ type: "image/jpeg", size: 2 })
  expect(open.get("img").attributes("src")).toBe("blob:first")
  frame(new Uint8Array([3]))
  await flushPromises()
  expect(open.get("img").attributes("src")).toBe("blob:second")
  expect(revoke).toHaveBeenCalledWith("blob:first")
  setVisible(open.element, false)
  await flushPromises()
  expect(unsubscribe).toHaveBeenCalledExactlyOnceWith(id)
  expect(revoke).toHaveBeenCalledWith("blob:second")
  frame(new Uint8Array([4]))
  await flushPromises()
  expect(open.find("img").exists()).toBe(false)
  setVisible(open.element, true)
  await flushPromises()
  expect(api.preview).toHaveBeenCalledTimes(2)
  expect(TestPeer.instances).toHaveLength(0)
})

test("a machine without JPEG support can still open the full viewer", async () => {
  stubPreviewVisibility()
  const { api, open } = await setup(undefined, false)
  await wrapper!.setProps({ active: true })
  expect(open.text()).toContain("Preview unavailable")
  expect(api.offer).not.toHaveBeenCalled()
  await open.trigger("click")
  expect(wrapper!.emitted("open")).toEqual([[]])
})

test("native previews open the selected display directly with control, without a browser navigation", async () => {
  const openNative = vi.fn(async () => {})
  const current = await setup(openNative)
  await current.open.trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 65539, control: true, locale: "en-US", theme: "light" })
  expect(wrapper!.emitted("open")).toBeUndefined()
  expect(current.api.offer).not.toHaveBeenCalled()
  expect(TestPeer.instances).toHaveLength(0)
})

test("native launch uses the current language and theme", async () => {
  const openNative = vi.fn(async () => {})
  const current = await setup(openNative)
  i18n.global.locale.value = "ja-JP"
  await useAppearanceStore(pinia).set({ theme: "dark" })
  await current.open.trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledExactlyOnceWith({ displayId: 65539, control: true, locale: "ja-JP", theme: "dark" })
})

test("browser and PWA previews retain their open event for embedded viewing", async () => {
  const current = await setup()
  await current.open.trigger("click")
  expect(wrapper!.emitted("open")).toEqual([[]])
})

test("native launch disables the preview until opening finishes", async () => {
  const opening = deferred<void>()
  const openNative = vi.fn(() => opening.promise)
  const current = await setup(openNative)
  await current.open.trigger("click")
  expect(current.open.attributes("disabled")).toBeDefined()
  expect(wrapper!.text()).toContain("Opening native desktop window…")
  await current.open.trigger("click")
  expect(openNative).toHaveBeenCalledOnce()
  opening.resolve()
  await flushPromises()
  expect(current.open.attributes("disabled")).toBeUndefined()
  expect(wrapper!.emitted("open")).toBeUndefined()
})

test("native launch failures remain on the preview and retry from the notice", async () => {
  const openNative = vi.fn(async () => {}).mockRejectedValueOnce(new Error("Viewer executable is unavailable"))
  const current = await setup(openNative)
  await current.open.trigger("click")
  await flushPromises()
  const notice = wrapper!.get("[data-error-notice]")
  expect(notice.text()).toContain("Could not open the desktop window")
  expect(notice.text()).toContain("Viewer executable is unavailable")
  expect(current.open.attributes("disabled")).toBeUndefined()
  expect(wrapper!.emitted("open")).toBeUndefined()
  await notice.get("button").trigger("click")
  await flushPromises()
  expect(openNative).toHaveBeenCalledTimes(2)
  expect(wrapper!.find("[data-error-notice]").exists()).toBe(false)
})
