import { mount } from "@vue/test-utils"
import { defineComponent, h } from "vue"
import { expect, test } from "vitest"
import { i18n } from "../../i18n/index.ts"
import ModelPreview from "./ModelPreview.vue"

const passthrough = defineComponent({
  setup(_, { slots }) { return () => h("div", slots.default?.()) },
})

test("inline unmodified wheel does not reach orbit controls", async () => {
  const wrapper = mount(ModelPreview, {
    props: { src: "missing.glb", mode: "inline" },
    global: {
      plugins: [i18n],
      stubs: {
        TresCanvas: passthrough,
        OrbitControls: true,
        TresPerspectiveCamera: true,
        TresAmbientLight: true,
        TresDirectionalLight: true,
        TresGridHelper: true,
      },
    },
  })
  const stage = wrapper.get("[data-preview-stage]")
  const child = document.createElement("div")
  stage.element.appendChild(child)
  let reached = false
  child.addEventListener("wheel", () => { reached = true })
  child.dispatchEvent(new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true }))
  expect(reached).toBe(false)
  reached = false
  const zoom = new WheelEvent("wheel", { deltaY: -40, bubbles: true, cancelable: true })
  Object.defineProperty(zoom, "ctrlKey", { value: true })
  child.dispatchEvent(zoom)
  expect(reached).toBe(true)
  wrapper.unmount()
})
