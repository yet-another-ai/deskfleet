import { mount, type VueWrapper } from "@vue/test-utils"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import OnboardingReel from "./OnboardingReel.vue"

let view: VueWrapper

function render() {
  view = mount(OnboardingReel, { global: { plugins: [i18n] } })
}

afterEach(() => {
  view.unmount()
  sessionStorage.clear()
  vi.restoreAllMocks()
})

const current = () => view.get('[aria-current="step"]').attributes("aria-label")
const finish = () => view.get('[aria-current="step"] .progress').trigger("animationend")

test("each completed shot advances the tour once, looping after the remote desktop", async () => {
  render()
  expect(current()).toBe("Connect your machines")
  for (const title of ["Run agents in parallel", "Review the changes", "Try it on the remote desktop", "Connect your machines"]) {
    await finish()
    expect(current()).toBe(title)
  }
})

test("pausing survives a new sign-in page and allows manual selection without restarting playback", async () => {
  render()
  await view.get('[aria-label="Pause tour"]').trigger("click")
  view.unmount()
  render()
  await view.get('[aria-label="Review the changes"]').trigger("click")
  expect(view.classes()).toContain("still")
  await finish()
  expect(current()).toBe("Review the changes")
  await view.get('[aria-label="Play tour"]').trigger("click")
  await finish()
  expect(current()).toBe("Try it on the remote desktop")
})

test("reduced motion keeps all four illustrations available without autoplay", async () => {
  vi.spyOn(window, "matchMedia").mockImplementation(query =>
    Object.assign(new EventTarget(), { matches: query.includes("prefers-reduced-motion"), media: query }) as MediaQueryList)
  render()
  expect(view.findAll("button")).toHaveLength(4)
  await view.get('[aria-label="Run agents in parallel"]').trigger("click")
  await finish()
  expect(current()).toBe("Run agents in parallel")
  expect(view.text()).toContain("Claude Code")
})
