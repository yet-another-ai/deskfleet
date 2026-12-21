import { mount } from "@vue/test-utils"
import { expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import SessionWorkingIndicator from "./SessionWorkingIndicator.vue"

test("SessionWorkingIndicator renders the growing hexagonal snowflake during Christmas", () => {
  const festive = mount(SessionWorkingIndicator, {
    props: { state: "working", christmas: true },
    global: { plugins: [i18n] },
  })
  const snowflake = festive.get("svg[data-working-snowflake]")
  expect(snowflake.find("polygon.working-snowflake-core").exists()).toBe(true)
  expect(snowflake.findAll("path.working-snowflake-axis")).toHaveLength(6)
  expect(snowflake.findAll("path.working-snowflake-branch")).toHaveLength(12)
  festive.unmount()

  const regular = mount(SessionWorkingIndicator, {
    props: { state: "working", christmas: false },
    global: { plugins: [i18n] },
  })
  expect(regular.find("svg[data-working-snowflake]").exists()).toBe(false)
  expect(regular.get("svg").classes()).toContain("animate-spin")
  regular.unmount()
})
