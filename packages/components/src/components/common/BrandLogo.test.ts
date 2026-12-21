import { mount } from "@vue/test-utils"
import { expect, test } from "vitest"
import BrandLogo from "./BrandLogo.vue"

test("BrandLogo switches between the default and Christmas Arctic fox assets", () => {
  const regular = mount(BrandLogo, { props: { christmas: false } })
  expect(regular.get("img").attributes("src")).toContain("deskfleet.svg")
  expect(regular.get("img").attributes("data-seasonal")).toBeUndefined()
  regular.unmount()

  const festive = mount(BrandLogo, { props: { christmas: true } })
  expect(festive.get("img").attributes("src")).toContain("deskfleet-christmas.svg")
  expect(festive.get("img").attributes("data-seasonal")).toBe("christmas")
  festive.unmount()
})
