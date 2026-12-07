import { mount } from "@vue/test-utils"
import { expect, test, vi } from "vitest"
import { defineComponent, h, ref } from "vue"
import { useDropZone } from "./useDropZone.ts"

function dragEvent(type: string, dataTransfer: DataTransfer): DragEvent {
  const event = new Event(type, { bubbles: true, cancelable: true })
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer })
  return event as DragEvent
}

function fileTransfer(): DataTransfer {
  const transfer = new DataTransfer()
  transfer.items.add(new File(["hello"], "note.txt"))
  Object.defineProperty(transfer, "types", { value: ["Files"] })
  return transfer
}

test("leaves unhandled drags untouched even when disabled and handles enabled/disabled transitions", async () => {
  const enabled = ref(true)
  const disabled = ref(true)
  const onDrop = vi.fn()
  const zoneRef = ref<HTMLElement | null>(null)

  const Harness = defineComponent({
    setup() {
      const state = useDropZone<string>(zoneRef, {
        enabled,
        disabled,
        resolveTarget: event => (event.target instanceof Element ? event.target.getAttribute("data-folder") ?? undefined : undefined),
        onDrop,
      })
      return () => h("div", {
        ref: zoneRef,
        "data-over": state.isOverDropZone.value ? "true" : "false",
        "data-target": state.dropTarget.value ?? "",
      }, [
        h("span", { "data-folder": "/sub" }, "sub"),
        h("span", { "data-file": "readme" }, "readme"),
      ])
    },
  })

  const wrapper = mount(Harness)
  try {
    await wrapper.vm.$nextTick()
    const root = wrapper.element as HTMLElement
    const folder = root.querySelector("[data-folder]")!
    const file = root.querySelector("[data-file]")!

    // Dockview move-only tab drag stays untouched even while drop zone is disabled
    const tabDrag = new DataTransfer()
    tabDrag.setData("text/plain", "")
    tabDrag.dropEffect = "move"
    for (const type of ["dragenter", "dragover", "dragleave", "drop"]) {
      const event = dragEvent(type, tabDrag)
      root.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(tabDrag.dropEffect).toBe("move")
    }

    // While disabled, matching file drags still prevent browser navigation but reject drops
    const files = fileTransfer()
    const blockedOver = dragEvent("dragover", files)
    folder.dispatchEvent(blockedOver)
    expect(blockedOver.defaultPrevented).toBe(true)
    expect(files.dropEffect).toBe("none")
    expect(root.getAttribute("data-over")).toBe("false")
    folder.dispatchEvent(dragEvent("drop", files))
    expect(onDrop).not.toHaveBeenCalled()

    // Becoming ready mid-drag activates on next dragover and resolves nested target
    disabled.value = false
    const activeOver = dragEvent("dragover", files)
    folder.dispatchEvent(activeOver)
    await wrapper.vm.$nextTick()
    expect(activeOver.defaultPrevented).toBe(true)
    expect(files.dropEffect).toBe("copy")
    expect(root.getAttribute("data-over")).toBe("true")
    expect(root.getAttribute("data-target")).toBe("/sub")

    file.dispatchEvent(dragEvent("dragover", files))
    await wrapper.vm.$nextTick()
    expect(root.getAttribute("data-over")).toBe("true")
    expect(root.getAttribute("data-target")).toBe("")

    folder.dispatchEvent(dragEvent("drop", files))
    await wrapper.vm.$nextTick()
    expect(onDrop).toHaveBeenCalledExactlyOnceWith(files, "/sub", expect.any(Event))
    expect(root.getAttribute("data-over")).toBe("false")

    // When disabled completely via enabled=false, file drags are not intercepted at all
    enabled.value = false
    const passthrough = dragEvent("drop", files)
    root.dispatchEvent(passthrough)
    expect(passthrough.defaultPrevented).toBe(false)
    expect(onDrop).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
  }
})
