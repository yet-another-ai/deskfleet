import { flushPromises, mount } from "@vue/test-utils"
import { BoxGeometry, BufferGeometry, Material, Mesh, MeshStandardMaterial, PerspectiveCamera, Texture, Vector3 } from "three"
import { OrbitControls as ThreeOrbitControls } from "three/addons/controls/OrbitControls.js"
import { defineComponent, h, onBeforeUnmount, provide, shallowRef, watchEffect } from "vue"
import { afterEach, expect, test, vi } from "vitest"
import { i18n } from "../../i18n/index.ts"
import { registerPreviewActionsKey, type PreviewToolbarAction } from "../../services/preview.ts"
import ModelPreview, { disposeModelObject } from "./ModelPreview.vue"

afterEach(() => {
  vi.restoreAllMocks()
})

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

test("disposes material texture slots, ImageBitmaps, and loaded STL geometry/materials on replacement and unmount", async () => {
  const makeTex = (withBitmap = false) => {
    const tex = new Texture()
    const close = vi.fn()
    if (withBitmap) tex.image = { close }
    const spy = vi.spyOn(tex, "dispose")
    return { tex, spy, close }
  }
  const sharedMap = makeTex(true)
  const normalMap = makeTex(false)
  const roughnessMap = makeTex(true)

  const matA = new MeshStandardMaterial({
    map: sharedMap.tex,
    normalMap: normalMap.tex,
    roughnessMap: roughnessMap.tex,
  })
  const matB = new MeshStandardMaterial({
    map: sharedMap.tex,
  })
  const mesh = new Mesh(new BoxGeometry(1, 1, 1), [matA, matB])
  const geoSpy = vi.spyOn(mesh.geometry, "dispose")
  const matASpy = vi.spyOn(matA, "dispose")
  const matBSpy = vi.spyOn(matB, "dispose")

  disposeModelObject(mesh)

  expect(geoSpy).toHaveBeenCalledOnce()
  expect(matASpy).toHaveBeenCalledOnce()
  expect(matBSpy).toHaveBeenCalledOnce()
  expect(sharedMap.spy).toHaveBeenCalledOnce()
  expect(sharedMap.close).toHaveBeenCalledOnce()
  expect(normalMap.spy).toHaveBeenCalledOnce()
  expect(roughnessMap.spy).toHaveBeenCalledOnce()
  expect(roughnessMap.close).toHaveBeenCalledOnce()

  // Component-driven disposal across props.data replacement and unmount
  const stlBytes = new TextEncoder().encode(
    "solid s\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid s\n",
  )
  const protoGeoDispose = vi.spyOn(BufferGeometry.prototype, "dispose")
  const protoMatDispose = vi.spyOn(Material.prototype, "dispose")

  const wrapper = mount(ModelPreview, {
    props: { src: "", data: stlBytes, filename: "part-a.stl", mode: "tab" },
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
  await flushPromises()
  expect(protoGeoDispose).not.toHaveBeenCalled()

  // Replacing props.data disposes the previous STL mesh's geometry and material.
  await wrapper.setProps({ data: new Uint8Array(stlBytes), filename: "part-b.stl" })
  await flushPromises()
  expect(protoGeoDispose).toHaveBeenCalledTimes(1)
  expect(protoMatDispose).toHaveBeenCalledTimes(1)

  // Unmounting disposes the active STL mesh's geometry and material.
  wrapper.unmount()
  expect(protoGeoDispose).toHaveBeenCalledTimes(2)
  expect(protoMatDispose).toHaveBeenCalledTimes(2)
})

test("wires min/max distance onto real Three.js OrbitControls, preserves orbit on zoom, recovers from distance===0, and clears damping inertia on reset", async () => {
  const camera = new PerspectiveCamera()
  camera.position.set(4, 2, 1)
  const domElement = document.createElement("div")
  document.body.appendChild(domElement)
  const realControls = new ThreeOrbitControls(camera, domElement)
  realControls.target.set(0, 2, 1)

  const controlsStub = defineComponent({
    props: {
      makeDefault: { type: Boolean, default: false },
      enableDamping: { type: Boolean, default: false },
      minDistance: { type: Number, default: 0 },
      maxDistance: { type: Number, default: Infinity },
    },
    setup(stubProps, { expose }) {
      watchEffect(() => {
        realControls.enableDamping = stubProps.enableDamping
        realControls.minDistance = stubProps.minDistance
        realControls.maxDistance = stubProps.maxDistance
      })
      onBeforeUnmount(() => { realControls.dispose() })
      expose({ instance: shallowRef(realControls) })
      return () => h("div")
    },
  })

  let actions: PreviewToolbarAction[] = []
  const Host = defineComponent({
    setup() {
      provide(registerPreviewActionsKey, next => { actions = next })
      return () => h(ModelPreview, { src: "", mode: "tab" })
    },
  })

  const wrapper = mount(Host, {
    global: {
      plugins: [i18n],
      stubs: {
        TresCanvas: passthrough,
        OrbitControls: controlsStub,
        TresPerspectiveCamera: true,
        TresAmbientLight: true,
        TresDirectionalLight: true,
        TresGridHelper: true,
      },
    },
  })

  try {
    // Verify <OrbitControls> receives ModelPreview's distance bounds & damping config.
    expect(realControls.enableDamping).toBe(true)
    expect(realControls.minDistance).toBe(0.05)
    expect(realControls.maxDistance).toBe(500)

    const zoomIn = actions.find(a => a.id === "zoom-in")!
    const zoomOut = actions.find(a => a.id === "zoom-out")!
    const resetBtn = actions.find(a => a.id === "reset")!

    // Zoom in along orbited +X vector from [4, 2, 1] toward target [0, 2, 1] -> [3.2, 2, 1]
    zoomIn.onClick()
    expect(camera.position.x).toBeCloseTo(3.2, 5)
    expect(camera.position.y).toBeCloseTo(2, 5)
    expect(camera.position.z).toBeCloseTo(1, 5)

    zoomOut.onClick()
    expect(camera.position.x).toBeCloseTo(4, 5)
    expect(camera.position.y).toBeCloseTo(2, 5)
    expect(camera.position.z).toBeCloseTo(1, 5)

    // Degenerate distance === 0 branch recovers cleanly to minDistance (0.05) along default camera axis.
    camera.position.copy(realControls.target)
    zoomIn.onClick()
    expect(camera.position.distanceTo(realControls.target)).toBeCloseTo(0.05, 5)
    const dir = camera.position.clone().sub(realControls.target).normalize()
    const expectedDir = new Vector3(0, 1.5, 3.5).normalize()
    expect(dir.x).toBeCloseTo(expectedDir.x, 5)
    expect(dir.y).toBeCloseTo(expectedDir.y, 5)
    expect(dir.z).toBeCloseTo(expectedDir.z, 5)

    // Inject active damping velocity (_sphericalDelta + _panOffset), then resetView() must zero residual drift.
    const internals = realControls as unknown as {
      _sphericalDelta: { theta: number; phi: number }
      _panOffset: Vector3
    }
    internals._sphericalDelta.theta = 0.75
    internals._sphericalDelta.phi = -0.35
    internals._panOffset.set(1.5, -0.8, 0.4)

    resetBtn.onClick()
    expect(realControls.target.toArray()).toEqual([0, 0, 0])
    expect(camera.position.x).toBeCloseTo(0, 5)
    expect(camera.position.y).toBeCloseTo(1.5, 5)
    expect(camera.position.z).toBeCloseTo(3.5, 5)

    // Subsequent animation frame update must NOT drift away from the reset pose.
    realControls.update()
    expect(realControls.target.x).toBeCloseTo(0, 5)
    expect(realControls.target.y).toBeCloseTo(0, 5)
    expect(realControls.target.z).toBeCloseTo(0, 5)
    expect(camera.position.x).toBeCloseTo(0, 5)
    expect(camera.position.y).toBeCloseTo(1.5, 5)
    expect(camera.position.z).toBeCloseTo(3.5, 5)
  } finally {
    wrapper.unmount()
    domElement.remove()
  }
})

test("aborts superseded fetches and surfaces HTTP errors instead of parsing error payloads", async () => {
  const signals: AbortSignal[] = []
  vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
    if (init?.signal) signals.push(init.signal)
    return Promise.resolve(new Response("Not Found", { status: 404 }))
  })
  const wrapper = mount(ModelPreview, {
    props: { src: "https://example.test/missing.stl", filename: "missing.stl", mode: "tab" },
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
  await flushPromises()
  expect(wrapper.get('[role="alert"]').text()).toContain("404")

  await wrapper.setProps({ src: "https://example.test/next.stl" })
  expect(signals[0]?.aborted).toBe(true)
  wrapper.unmount()
  expect(signals[1]?.aborted).toBe(true)
})
