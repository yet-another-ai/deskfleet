import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { defineComponent, ref } from "vue"
import UiDialog from "./UiDialog.vue"
import UiDropdownMenu from "./UiDropdownMenu.vue"
import { UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator } from "./ui-menu.ts"

let wrapper: VueWrapper | undefined
const page = () => new DOMWrapper(document.body)
afterEach(async () => { wrapper?.unmount(); wrapper = undefined; await flushPromises() })

test("renders template labels, radio groups, checkboxes, separators, and preventClose items with fallthrough attrs", async () => {
  const rescan = vi.fn()
  const remove = vi.fn()
  wrapper = mount(defineComponent({
    components: { UiDropdownMenu, UiMenuCheckboxItem, UiMenuItem, UiMenuLabel, UiMenuRadioGroup, UiMenuRadioItem, UiMenuSeparator },
    setup: () => ({ team: ref("team-a"), notify: ref(false), rescan, remove }),
    template: `
      <UiDropdownMenu label="Actions">
        <template #trigger>Open</template>
        <UiMenuLabel>Teams</UiMenuLabel>
        <UiMenuRadioGroup v-model="team">
          <UiMenuRadioItem value="team-a" data-team="team-a">Alpha</UiMenuRadioItem>
          <UiMenuRadioItem value="team-b" data-team="team-b">Beta</UiMenuRadioItem>
        </UiMenuRadioGroup>
        <UiMenuSeparator />
        <UiMenuCheckboxItem v-model:checked="notify" data-action="notify">Notifications</UiMenuCheckboxItem>
        <UiMenuItem prevent-close data-action="rescan" @select="rescan">Rescan</UiMenuItem>
        <UiMenuItem danger data-action="remove" @select="remove">Remove</UiMenuItem>
      </UiDropdownMenu>
    `,
  }), { attachTo: document.body })

  const trigger = wrapper.get('button[aria-label="Actions"]')
  const pointer = new PointerEvent("pointerdown", { bubbles: true, cancelable: true })
  trigger.element.dispatchEvent(pointer)
  expect(pointer.defaultPrevented).toBe(true)
  await trigger.trigger("click"); await flushPromises()
  expect(page().findAll('[role="separator"]')).toHaveLength(1)
  expect(page().get('[data-team="team-a"]').attributes("aria-checked")).toBe("true")

  await page().get('[data-action="notify"]').trigger("click"); await flushPromises()
  expect((wrapper.vm as unknown as { notify: boolean }).notify).toBe(true)
  expect(page().find('[role="menu"]').exists()).toBe(true)

  await page().get('[data-action="rescan"]').trigger("click"); await flushPromises()
  expect(rescan).toHaveBeenCalledTimes(1)
  expect(page().find('[role="menu"]').exists()).toBe(true)

  await page().get('[data-team="team-b"]').trigger("click"); await flushPromises()
  expect((wrapper.vm as unknown as { team: string }).team).toBe("team-b")

  await wrapper.get('button[aria-label="Actions"]').trigger("click"); await flushPromises()
  expect(page().get('[data-team="team-b"]').attributes("aria-checked")).toBe("true")
  expect(page().get('[data-action="remove"]').classes()).toContain("text-ui-danger")
  await page().get('[data-action="remove"]').trigger("click"); await flushPromises()
  expect(remove).toHaveBeenCalledTimes(1)
  expect(page().find('[role="menu"]').exists()).toBe(false)
})

test("opensDialog items hand focus back to the durable trigger before mounting UiDialog", async () => {
  vi.useFakeTimers()
  try {
    wrapper = mount(defineComponent({
      components: { UiDropdownMenu, UiMenuItem, UiDialog },
      setup: () => ({ editing: ref(false) }),
      template: '<UiDropdownMenu label="Provider actions" trigger-variant="icon"><template #trigger>+</template><UiMenuItem opens-dialog @select="editing = true">Edit</UiMenuItem></UiDropdownMenu><UiDialog v-if="editing" title="Edit provider" @close="editing = false"><input aria-label="Name" /></UiDialog>',
    }), { attachTo: document.body })

    const trigger = wrapper.get<HTMLButtonElement>('button[aria-label="Provider actions"]')
    trigger.element.focus()
    await trigger.trigger("keydown", { key: "ArrowDown" }); await flushPromises()
    const item = page().get<HTMLElement>('[role="menuitem"]')
    item.element.focus()
    await item.trigger("keydown", { key: "Enter" }); await flushPromises()
    await vi.runAllTimersAsync(); await flushPromises()

    const input = page().get<HTMLInputElement>('[role="dialog"] input')
    expect(document.activeElement).toBe(input.element)
    await input.trigger("keydown", { key: "Escape" })
    await vi.runAllTimersAsync(); await flushPromises()
    expect(page().find('[role="dialog"]').exists()).toBe(false)
    expect(document.activeElement).toBe(trigger.element)
  } finally { vi.useRealTimers() }
})
