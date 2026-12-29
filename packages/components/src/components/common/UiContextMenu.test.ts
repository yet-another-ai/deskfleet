import { Copy, Trash2 } from "@lucide/vue"
import { DOMWrapper, flushPromises, mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { h } from "vue"
import UiContextMenu from "./UiContextMenu.vue"
import { UiMenuItem, UiMenuSeparator } from "./ui-menu.ts"

let wrapper: VueWrapper | undefined
const page = () => new DOMWrapper(document.body)
afterEach(async () => { wrapper?.unmount(); wrapper = undefined; await flushPromises() })

function render(menuSlot: () => unknown, props: Record<string, unknown> = {}) {
  wrapper = mount(UiContextMenu, {
    attachTo: document.body,
    props: { label: "Item actions", ...props },
    slots: {
      default: ({ openActions }: { openActions: (event?: Event) => void }) => h("button", { type: "button", onClick: (event: MouseEvent) => openActions(event) }, "Target"),
      menu: menuSlot,
    },
  })
  return wrapper
}

test("opens at pointer coordinates and invokes enabled template actions", async () => {
  const onCopy = vi.fn()
  const onDelete = vi.fn()
  const view = render(() => [
    h(UiMenuItem, { icon: Copy, "data-action": "copy", onSelect: onCopy }, () => "Copy"),
    h(UiMenuSeparator),
    h(UiMenuItem, { icon: Trash2, danger: true, disabled: true, "data-action": "delete", onSelect: onDelete }, () => "Delete"),
  ])
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 72, clientY: 96 })
  view.get("button").element.dispatchEvent(event)
  await flushPromises()

  expect(event.defaultPrevented).toBe(true)
  const exposed = view.vm as unknown as { cursor?: { x: number; y: number }; pointerReference?: { getBoundingClientRect(): DOMRect } }
  expect(exposed.cursor).toEqual({ x: 72, y: 96 })
  expect(exposed.pointerReference?.getBoundingClientRect()).toMatchObject({ left: 72, top: 96, right: 72, bottom: 96 })
  expect(page().get('[role="menu"]').attributes("aria-label")).toBe("Item actions")
  expect(page().findAll('[role="separator"]')).toHaveLength(1)
  expect(page().findAll('[role="menuitem"]').map(item => item.text())).toEqual(["Copy", "Delete"])
  expect(page().get('[data-action="delete"]').classes()).toContain("text-ui-danger")
  expect(page().get('[data-action="delete"]').attributes("data-disabled")).toBeDefined()

  await page().get('[data-action="delete"]').trigger("click"); await flushPromises()
  expect(onDelete).not.toHaveBeenCalled()
  await page().get('[data-action="copy"]').trigger("click"); await flushPromises()
  expect(onCopy).toHaveBeenCalledTimes(1)
  expect(page().find('[role="menu"]').exists()).toBe(false)
})

test("respects beforeOpen cancellation and disabled menus without suppressing native contextmenu", async () => {
  const beforeOpen = vi.fn(() => false)
  const view = render(() => h(UiMenuItem, { onSelect: vi.fn() }, () => "Copy"), { beforeOpen })
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })
  view.get("button").element.dispatchEvent(event)
  expect(event.defaultPrevented).toBe(false)
  await flushPromises()
  expect(beforeOpen).toHaveBeenCalledTimes(1)
  expect(page().find('[role="menu"]').exists()).toBe(false)

  await view.setProps({ beforeOpen: undefined, disabled: true })
  const disabledEvent = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 })
  view.get("button").element.dispatchEvent(disabledEvent)
  await flushPromises()
  expect(disabledEvent.defaultPrevented).toBe(false)
  expect(page().find('[role="menu"]').exists()).toBe(false)
})

test("supports keyboard open, Escape focus restoration, and single active menu exclusion", async () => {
  const view = render(() => h(UiMenuItem, { onSelect: vi.fn() }, () => "Copy"), { touchLongPress: false })
  const button = view.get("button").element
  button.focus()
  await view.get("button").trigger("keydown", { key: "F10", shiftKey: true }); await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(true)

  const second = mount(UiContextMenu, {
    attachTo: document.body,
    props: { label: "Second menu" },
    slots: { default: () => h("button", { type: "button" }, "Second"), menu: () => h(UiMenuItem, { onSelect: vi.fn() }, () => "Action B") },
  })
  try {
    second.get("button").element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
    await flushPromises()
    expect(page().findAll('[role="menu"]').map(el => el.attributes("aria-label"))).toEqual(["Second menu"])
    await page().get('[role="menu"]').trigger("keydown", { key: "Escape" }); await flushPromises()
    expect(page().find('[role="menu"]').exists()).toBe(false)
    await vi.waitFor(() => expect(document.activeElement).toBe(second.get("button").element))
  } finally { second.unmount() }
})

test("portals into a provided host and closes when the window blurs", async () => {
  const host = document.createElement("div")
  host.id = "menu-portal-host"
  document.body.appendChild(host)
  const view = render(() => h(UiMenuItem, { onSelect: vi.fn() }, () => "Copy"), { portalTo: host })
  view.get("button").element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }))
  await flushPromises()
  expect(host.querySelector('[role="menu"]')).not.toBeNull()
  window.dispatchEvent(new Event("blur"))
  await flushPromises()
  expect(page().find('[role="menu"]').exists()).toBe(false)
  host.remove()
})

test("keeps pointer anchor pinned until unmount and clears stale pointer on close", async () => {
  const view = render(() => h(UiMenuItem, { onSelect: vi.fn() }, () => "Copy"))
  const exposed = view.vm as unknown as { open: boolean; cursor?: { x: number; y: number }; pointerReference?: { getBoundingClientRect(): DOMRect } | null; close: () => void }
  view.get("button").element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX: 120, clientY: 180 }))
  await flushPromises()
  expect(exposed.cursor).toEqual({ x: 120, y: 180 })
  exposed.close()
  expect(exposed.open).toBe(false)
  expect(exposed.cursor).toEqual({ x: 120, y: 180 })
  await flushPromises()
  expect(exposed.cursor).toBeUndefined()
  expect(exposed.pointerReference).toBeNull()
})
