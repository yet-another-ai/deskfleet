import { effectScope, nextTick, ref } from "vue"
import { expect, test, vi } from "vitest"
import { useDocumentScrollSync } from "./useDocumentScrollSync.ts"

function makePane(line: number) {
  const element = document.createElement("div")
  const scrollToLine = vi.fn()
  return { element, scrollToLine, pane: { viewportElement: element, topLine: () => line, scrollToLine } }
}

function settle(): void {
  // One frame writes the follower, the next clears the applying guard.
  vi.advanceTimersByTime(50)
}

test("the touched pane drives and the follower never writes back", () => {
  vi.useFakeTimers()
  const source = makePane(12), preview = makePane(3)
  const scope = effectScope()
  scope.run(() => useDocumentScrollSync({ enabled: () => true, source: () => source.pane, preview: () => preview.pane }))

  source.element.dispatchEvent(new Event("scroll"))
  settle()
  expect(preview.scrollToLine).toHaveBeenCalledExactlyOnceWith(12)
  expect(source.scrollToLine).not.toHaveBeenCalled()

  preview.element.dispatchEvent(new Event("scroll"))
  settle()
  expect(source.scrollToLine).not.toHaveBeenCalled()

  preview.element.dispatchEvent(new WheelEvent("wheel"))
  preview.element.dispatchEvent(new Event("scroll"))
  settle()
  expect(source.scrollToLine).toHaveBeenCalledExactlyOnceWith(3)

  scope.stop()
  vi.useRealTimers()
})

test("stays detached until enabled and reports the anchor line", async () => {
  vi.useFakeTimers()
  const source = makePane(7), preview = makePane(2)
  const onAnchor = vi.fn()
  const enabled = ref(false)
  const scope = effectScope()
  scope.run(() => useDocumentScrollSync({ enabled: () => enabled.value, source: () => source.pane, preview: () => preview.pane, onAnchor }))

  source.element.dispatchEvent(new Event("scroll"))
  settle()
  expect(preview.scrollToLine).not.toHaveBeenCalled()

  enabled.value = true
  await nextTick()
  settle()
  source.element.dispatchEvent(new Event("scroll"))
  settle()
  expect(onAnchor).toHaveBeenCalledWith(7)
  expect(preview.scrollToLine).toHaveBeenCalledWith(7)

  scope.stop()
  vi.useRealTimers()
})
