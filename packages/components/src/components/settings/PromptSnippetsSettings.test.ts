import { flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { createPinia, disposePinia, setActivePinia } from "pinia"
import { afterEach, expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { PROMPT_SNIPPETS_STORAGE_KEY } from "../../stores/prompt-snippets.ts"
import PromptSnippetsSettings from "./PromptSnippetsSettings.vue"

let pinia: ReturnType<typeof createPinia> | undefined
let wrapper: VueWrapper | undefined
afterEach(() => {
  wrapper?.unmount()
  wrapper = undefined
  if (pinia) disposePinia(pinia)
  pinia = undefined
  localStorage.removeItem(PROMPT_SNIPPETS_STORAGE_KEY)
})

async function setup() {
  pinia = createPinia()
  setActivePinia(pinia)
  wrapper = mount(PromptSnippetsSettings, {
    attachTo: document.body,
    global: { plugins: [pinia, i18n], stubs: { teleport: { inheritAttrs: false, template: "<slot />" } } },
  })
  await flushPromises()
  return wrapper
}

test("adds, edits, and removes prompt snippets with persisted content", async () => {
  const settings = await setup()
  expect(settings.text()).toContain("No prompt snippets yet.")
  await settings.get("[data-prompt-add]").trigger("click")
  await settings.get('[name="prompt-command"]').setValue("/review")
  await settings.get('[name="prompt-description"]').setValue("Review a diff")
  await settings.get('[name="prompt-content"]').setValue("Review the diff for regressions.")
  await settings.get("[role=dialog] form").trigger("submit")
  await flushPromises()
  expect(settings.get("[data-prompt-snippet]").text()).toContain("/review")
  expect(settings.get("[data-prompt-snippet]").text()).toContain("Review the diff for regressions.")
  const created = JSON.parse(localStorage.getItem(PROMPT_SNIPPETS_STORAGE_KEY)!)
  expect(created).toHaveLength(1)
  expect(created[0]).toMatchObject({ command: "review", description: "Review a diff", content: "Review the diff for regressions." })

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

test("warns about duplicate, invalid, and reserved shortcut names", async () => {
  localStorage.setItem(PROMPT_SNIPPETS_STORAGE_KEY, JSON.stringify([
    { id: "review", command: "review", description: "", content: "Review the change." },
  ]))
  const settings = await setup()
  await settings.get("[data-prompt-add]").trigger("click")
  const command = settings.get('[name="prompt-command"]')
  const save = settings.get("[data-prompt-save]")
  await command.setValue("REVIEW")
  await settings.get('[name="prompt-content"]').setValue("Duplicate")
  expect(settings.text()).toContain("Another prompt snippet already uses this command.")
  expect(save.attributes("disabled")).toBeDefined()
  await command.setValue("two words")
  expect(settings.text()).toContain("Use one word without spaces or slashes.")
  await command.setValue("i-have-adhd")
  expect(settings.text()).toContain("This command is reserved by DeskFleet.")
  await command.setValue("audit")
  await settings.get('[name="prompt-content"]').setValue("")
  expect(settings.text()).toContain("Enter the prompt text.")
  expect(save.attributes("disabled")).toBeDefined()
})
