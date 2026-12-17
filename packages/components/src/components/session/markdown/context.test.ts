import { expect, test, vi } from "vitest"
import katex from "katex"
import { renderCachedMath } from "./context.ts"

test("frequently used math survives eviction and display modes remain distinct", () => {
  const render = vi.spyOn(katex, "renderToString").mockImplementation(tex => tex)
  for (let i = 0; i < 2000; i++) renderCachedMath(String(i), false)
  renderCachedMath("0", false)
  renderCachedMath("0", true)
  renderCachedMath("0", false)
  expect(render).toHaveBeenCalledTimes(2001)
  renderCachedMath("1", false)
  expect(render).toHaveBeenCalledTimes(2002)
})

test("failed and oversized math renders can be retried", () => {
  const render = vi.spyOn(katex, "renderToString")
    .mockImplementationOnce(() => { throw new Error("incomplete") })
    .mockReturnValueOnce("x".repeat(2 * 1024 * 1024))
    .mockReturnValue("small")
  expect(renderCachedMath("a+b", true).ok).toBe(false)
  expect(renderCachedMath("a+b", true).ok).toBe(true)
  expect(renderCachedMath("a+b", true).html).toBe("small")
  expect(renderCachedMath("a+b", true).html).toBe("small")
  expect(render).toHaveBeenCalledTimes(3)
})
