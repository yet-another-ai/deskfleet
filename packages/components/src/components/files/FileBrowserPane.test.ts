import { flushPromises, mount } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import type { FileListing, FilesApi } from "@deskfleet/client/files"
import { i18n } from "../../i18n/index.ts"
import FileBrowserPane from "./FileBrowserPane.vue"

const listing: FileListing = {
  grantId: "local-files",
  path: "/Documents",
  parentPath: null,
  homePath: "/Documents",
  roots: [{ name: "Documents", path: "/Documents" }],
  entries: [{ name: "note.txt", path: "/Documents/note.txt", kind: "file", size: 4, modifiedAt: 1 }],
}

function api(overrides: Partial<FilesApi> = {}): FilesApi {
  return {
    list: vi.fn(async () => listing),
    chooseLocalDirectory: vi.fn(async () => listing),
    enqueue: vi.fn(async () => "transfer"),
    transfers: vi.fn(async () => []),
    cancel: vi.fn(async () => {}),
    retry: vi.fn(async () => {}),
    onChanged: () => () => {},
    resolveResource: vi.fn(),
    readResource: vi.fn(),
    saveResource: vi.fn(),
    ...overrides,
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

test("local panes show the folder picker outside HarmonyOS NEXT", async () => {
  const files = api()
  const wrapper = mount(FileBrowserPane, {
    props: {
      api: files,
      target: { kind: "local" },
      name: "Local",
      resetKey: 0,
      selection: [],
    },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  expect(wrapper.find(`button[aria-label="${i18n.global.t("files.chooseFolder")}"]`).exists()).toBe(true)
  wrapper.unmount()
})

test("HarmonyOS NEXT hides the unsupported external folder picker", async () => {
  vi.stubGlobal("Capacitor", { isNativePlatform: () => true, getPlatform: () => "ohos" })
  const files = api()
  const wrapper = mount(FileBrowserPane, {
    props: {
      api: files,
      target: { kind: "local" },
      name: "Local",
      resetKey: 0,
      selection: [],
    },
    global: { plugins: [i18n] },
  })
  await flushPromises()
  expect(wrapper.find(`button[aria-label="${i18n.global.t("files.chooseFolder")}"]`).exists()).toBe(false)
  expect(files.chooseLocalDirectory).not.toHaveBeenCalled()
  wrapper.unmount()
})
