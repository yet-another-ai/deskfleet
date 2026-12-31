import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { ref } from "vue"
import { afterEach, expect, test } from "vitest"
import { accountSessionKey, type AccountSession } from "../../composables/useAccountSession.ts"
import { i18n } from "../../i18n/index.ts"
import { PROMPT_SNIPPETS_STORAGE_KEY, usePromptSnippetsStore } from "../../stores/prompt-snippets.ts"
import PromptSnippetsSettings from "./PromptSnippetsSettings.vue"

let pinia: ReturnType<typeof createPinia> | undefined
let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) disposePinia(pinia)
  pinia = undefined
  localStorage.clear()
})

async function setup(account?: AccountSession) {
  pinia = createPinia()
  setActivePinia(pinia)
  wrapper = mount(PromptSnippetsSettings, {
    attachTo: document.body,
    global: {
      plugins: [pinia, i18n],
      provide: account ? { [accountSessionKey as symbol]: account } : {},
      stubs: { teleport: { inheritAttrs: false, template: "<slot />" } },
    },
  })
  await flushPromises()
  return wrapper
}

test("adds, edits, and removes prompt snippets with persisted content, including 81-emoji Unicode descriptions", async () => {
  const settings = await setup()
  expect(settings.text()).toContain("No prompt snippets yet.")
  const emoji81 = "🚀".repeat(81)
  await settings.get("[data-prompt-add]").trigger("click")
  await settings.get('[name="prompt-command"]').setValue("/review")
  await settings.get('[name="prompt-description"]').setValue(emoji81)
  await settings.get('[name="prompt-content"]').setValue("Review the diff for regressions.")
  await settings.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(settings.get("[data-prompt-snippet]").text()).toContain("/review")
  expect(settings.get("[data-prompt-snippet]").text()).toContain("Review the diff for regressions.")
  const created = JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)
  expect(created).toHaveLength(1)
  expect(created[0]).toMatchObject({ command: "review", description: emoji81, content: "Review the diff for regressions." })

  await settings.get("[data-prompt-edit]").trigger("click")
  await settings.get('[name="prompt-command"]').setValue("audit")
  await settings.get('[name="prompt-content"]').setValue("Audit the change.")
  await settings.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(settings.get("[data-prompt-snippet]").text()).toContain("/audit")
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)[0]).toMatchObject({ command: "audit", content: "Audit the change." })

  await settings.get("[data-prompt-remove]").trigger("click")
  await flushPromises()
  const confirm = settings.findAll('[role="dialog"] button').find(button => button.text() === "Remove")
  expect(confirm).toBeDefined()
  await confirm!.trigger("click")
  await flushPromises()
  expect(settings.text()).toContain("No prompt snippets yet.")
  expect(JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)).toEqual([])
})

test("warns about duplicate, invalid, reserved, >160-char descriptions, and >100 KB UTF-8 CJK bodies", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "review", command: "review", description: "", content: "Review the change." },
  ]))
  const settings = await setup()
  await settings.get("[data-prompt-add]").trigger("click")
  const command = settings.get('[name="prompt-command"]')
  const description = settings.get('[name="prompt-description"]')
  const content = settings.get('[name="prompt-content"]')
  const save = settings.get("[data-prompt-save]")

  await command.setValue("REVIEW")
  await content.setValue("Duplicate")
  expect(settings.text()).toContain("Another prompt snippet already uses this command.")
  expect(save.attributes("disabled")).toBeDefined()

  await command.setValue("two words")
  expect(settings.text()).toContain("Use one word without spaces or slashes.")

  await command.setValue("i-have-adhd")
  expect(settings.text()).toContain("This command is reserved by DeskFleet.")

  await command.setValue("a".repeat(49))
  expect(settings.text()).toContain("Use 48 characters or fewer for the command name.")

  await command.setValue("audit")
  await description.setValue("d".repeat(161))
  expect(settings.text()).toContain("Use 160 characters or fewer for the description.")
  expect(save.attributes("disabled")).toBeDefined()

  await description.setValue("Short note")
  await content.setValue("测".repeat(40_000))
  expect(settings.text()).toContain("Prompt text must be 100 KB or smaller.")
  expect(save.attributes("disabled")).toBeDefined()

  await content.setValue("")
  expect(settings.text()).toContain("Enter the prompt text.")
  expect(save.attributes("disabled")).toBeDefined()
})

test("renders conflict resolution cards for edited, renamed, and removed snippets and resolves Keep mine vs Use account copy", async () => {
  const fakeSession = {
    ready: ref(false),
    account: ref({ serverUrl: "https://fleet.example", siteAdmin: false, user: { id: "user-1", name: "Ada", email: "ada@example.test" } }),
    central: { onEvent: () => () => {} },
  } as unknown as AccountSession
  const settings = await setup(fakeSession)
  const store = usePromptSnippetsStore(pinia)
  store.snippets = [
    { id: "summary", command: "digest", description: "Local note", content: "Local prompt text" },
    { id: "notes", command: "notes", description: "", content: "Kept on this device" },
  ]
  store.syncState = "conflict"
  store.conflicts = [
    {
      id: "summary",
      local: { id: "summary", command: "digest", description: "Local note", content: "Local prompt text" },
      remote: { id: "summary", command: "summary", description: "Cloud note", content: "Cloud prompt text" },
    },
    {
      id: "notes",
      local: { id: "notes", command: "notes", description: "", content: "Kept on this device" },
      remote: null,
    },
  ]
  await flushPromises()

  expect(settings.get("[data-prompt-sync-state]").text()).toContain("Resolve conflicting changes below to finish syncing.")
  const conflictSection = settings.get("[data-prompt-conflicts]")
  expect(conflictSection.text()).toContain("Local prompt text")
  expect(conflictSection.text()).toContain("Cloud prompt text")
  expect(conflictSection.text()).toContain("/summary")
  expect(conflictSection.text()).toContain("Removed")

  // Unresolved remote command `/summary` is reserved in the Add dialog, and an unseen cloud owner `s2` (`/digest`) blocks saving `/digest` when editing `summary`!
  store.cloudSnippets = [
    { id: "summary", command: "summary", description: "Cloud note", content: "Cloud prompt text" },
    { id: "s2", command: "digest", description: "Other device digest", content: "Remote digest" },
  ]
  await flushPromises()
  await settings.get("[data-prompt-add]").trigger("click")
  await settings.get('[name="prompt-command"]').setValue("summary")
  await settings.get('[name="prompt-content"]').setValue("Try taking /summary")
  expect(settings.text()).toContain("Another prompt snippet already uses this command.")
  await settings.findAll('[role="dialog"] button').find(b => b.text() === "Cancel")!.trigger("click")
  await flushPromises()

  await settings.get('[data-prompt-snippet="summary"] [data-prompt-edit]').trigger("click")
  expect(settings.text()).toContain("Another prompt snippet already uses this command.")
  expect(settings.get("[data-prompt-save]").attributes("disabled")).toBeDefined()
  await settings.findAll('[role="dialog"] button').find(b => b.text() === "Cancel")!.trigger("click")
  await flushPromises()

  await settings.get('[data-prompt-conflict="summary"] [data-prompt-resolve-remote]').trigger("click")
  await flushPromises()
  expect(store.conflicts).toHaveLength(1)
  expect(store.snippets.find(s => s.id === "summary")?.content).toBe("Cloud prompt text")

  await settings.get('[data-prompt-conflict="notes"] [data-prompt-resolve-local]').trigger("click")
  await flushPromises()
  expect(store.conflicts).toEqual([])
  expect(settings.find("[data-prompt-conflicts]").exists()).toBe(false)
  expect(store.snippets.map(s => s.command)).toEqual(["summary", "digest", "notes"])
})
