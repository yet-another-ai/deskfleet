<script lang="ts">
import { RotateCcw, ZoomIn, ZoomOut } from "@lucide/vue"
import { OrbitControls } from "@tresjs/cientos"
import { TresCanvas } from "@tresjs/core"
import { Box3, Mesh, MeshStandardMaterial, Vector3, type Object3D } from "three"
import { FBXLoader } from "three/addons/loaders/FBXLoader.js"
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js"
import { OBJLoader } from "three/addons/loaders/OBJLoader.js"
import { STLLoader } from "three/addons/loaders/STLLoader.js"
import { ThreeMFLoader } from "three/addons/loaders/3MFLoader.js"
import { defineComponent, inject, onBeforeUnmount, ref, shallowRef, unref, watch, watchEffect, type MaybeRef, type PropType } from "vue"
import { useI18n } from "vue-i18n"
import { registerPreviewActionsKey, type PreviewMode } from "../../services/preview.ts"

const DEFAULT_CAMERA_POSITION = [0, 1.5, 3.5] as const
const MIN_CAMERA_DISTANCE = 0.05
const MAX_CAMERA_DISTANCE = 500

interface OrbitControlsInstance {
  object: Object3D
  target: Vector3
  target0: Vector3
  position0: Vector3
  enableDamping?: boolean
  minDistance?: number
  maxDistance?: number
  update: () => boolean | void
  reset: () => void
}

interface DisposableTexture {
  isTexture?: boolean
  dispose?: () => void
  image?: unknown
}

function disposeMaterial(material: unknown, seenTextures: Set<DisposableTexture>): void {
  if (!material || typeof material !== "object") return
  const record = material as Record<string, unknown> & { dispose?: () => void }
  for (const value of Object.values(record)) {
    if (!value || typeof value !== "object") continue
    const tex = value as DisposableTexture
    if (tex.isTexture !== true || seenTextures.has(tex)) continue
    seenTextures.add(tex)
    tex.dispose?.()
    const image = tex.image as { close?: () => void } | null | undefined
    if (typeof image?.close === "function") image.close()
  }
  record.dispose?.()
}

export function disposeModelObject(root: Object3D | null): void {
  if (!root) return
  const seenTextures = new Set<DisposableTexture>()
  root.traverse((node: Object3D & { geometry?: { dispose?: () => void }; material?: unknown }) => {
    node.geometry?.dispose?.()
    if (Array.isArray(node.material)) {
      for (const mat of node.material) disposeMaterial(mat, seenTextures)
    } else {
      disposeMaterial(node.material, seenTextures)
    }
  })
}

// TresCanvas mounts its default slot through a custom VDOM renderer; keep this
// SFC on standard <script> so global features.vapor leaves its slot in VDOM mode.
export default defineComponent({
  name: "ModelPreview",
  components: { TresCanvas, OrbitControls },
  props: {
    src: { type: String, required: true },
    data: { type: Object as PropType<Uint8Array>, default: undefined },
    mimeType: { type: String, default: undefined },
    filename: { type: String, default: undefined },
    mode: { type: String as PropType<PreviewMode>, required: true },
  },
  setup(props) {
    const { t } = useI18n()
    const registerActions = inject(registerPreviewActionsKey, undefined)
    const model = shallowRef<Object3D | null>(null)
    const controlsRef = shallowRef<{ instance?: MaybeRef<OrbitControlsInstance | null | undefined> } | null>(null)
    const error = ref<string>()
    let loadVersion = 0
    let activeAbort: AbortController | undefined

    const getControls = (): OrbitControlsInstance | undefined => unref(controlsRef.value?.instance) ?? undefined

    function detectFormat(): string {
      const mime = props.mimeType?.toLowerCase() ?? ""
      if (mime.includes("gltf") || mime.includes("glb")) return "gltf"
      if (mime.includes("stl")) return "stl"
      if (mime.includes("obj")) return "obj"
      if (mime.includes("fbx")) return "fbx"
      if (mime.includes("3mf")) return "3mf"
      return (props.filename || props.src).split(/[?#]/)[0]?.split(".").pop()?.toLowerCase() ?? "gltf"
    }

    async function resolveBuffer(signal: AbortSignal): Promise<ArrayBuffer> {
      if (props.data) return props.data.slice().buffer
      if (props.src.startsWith("data:")) {
        const comma = props.src.indexOf(",")
        if (comma < 0) throw new Error("Invalid data URL")
        const meta = props.src.slice(0, comma)
        const body = props.src.slice(comma + 1)
        if (meta.includes(";base64")) {
          const binary = atob(body)
          const bytes = new Uint8Array(binary.length)
          for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
          return bytes.buffer
        }
        return new TextEncoder().encode(decodeURIComponent(body)).buffer
      }
      const response = await fetch(props.src, { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.arrayBuffer()
    }

    function zoomBy(factor: number): void {
      const controls = getControls()
      if (!controls) return
      const offset = controls.object.position.clone().sub(controls.target)
      const currentDistance = offset.length()
      const minDistance = Math.max(MIN_CAMERA_DISTANCE, controls.minDistance || 0)
      const rawMax = controls.maxDistance
      const maxDistance = Math.min(
        MAX_CAMERA_DISTANCE,
        typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0 ? rawMax : MAX_CAMERA_DISTANCE,
      )
      if (currentDistance <= 1e-6) {
        offset.set(...DEFAULT_CAMERA_POSITION).setLength(minDistance)
      } else {
        const nextDistance = Math.min(maxDistance, Math.max(minDistance, currentDistance * factor))
        offset.multiplyScalar(nextDistance / currentDistance)
      }
      controls.object.position.copy(controls.target).add(offset)
      controls.update()
    }

    const zoomIn = () => zoomBy(0.8)
    const zoomOut = () => zoomBy(1.25)
    const resetView = () => {
      const controls = getControls()
      if (!controls) return
      const wasDamping = Boolean(controls.enableDamping)
      controls.enableDamping = false
      controls.update()
      controls.enableDamping = wasDamping
      controls.target0.set(0, 0, 0)
      controls.position0.set(...DEFAULT_CAMERA_POSITION)
      controls.reset()
    }

    watchEffect(() => {
      registerActions?.([
        { id: "zoom-in", icon: ZoomIn, label: t("mermaid.zoomIn"), onClick: zoomIn },
        { id: "zoom-out", icon: ZoomOut, label: t("mermaid.zoomOut"), onClick: zoomOut },
        { id: "reset", icon: RotateCcw, label: t("mermaid.resetView"), onClick: resetView },
      ])
    })

    watch(() => [props.src, props.data, props.mimeType, props.filename] as const, async ([url]) => {
      const version = ++loadVersion
      activeAbort?.abort()
      const abort = new AbortController()
      activeAbort = abort
      disposeModelObject(model.value)
      model.value = null
      error.value = undefined
      if (!url && !props.data) return
      try {
        const format = detectFormat()
        const buffer = await resolveBuffer(abort.signal)
        if (version !== loadVersion) return
        let loaded: Object3D
        if (format === "stl") {
          const geometry = new STLLoader().parse(buffer)
          geometry.computeVertexNormals()
          loaded = new Mesh(geometry, new MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.45, metalness: 0.15 }))
        } else if (format === "obj") {
          loaded = new OBJLoader().parse(new TextDecoder().decode(buffer))
        } else if (format === "fbx") {
          loaded = new FBXLoader().parse(buffer, "")
        } else if (format === "3mf") {
          loaded = new ThreeMFLoader().parse(buffer)
        } else {
          loaded = (await new GLTFLoader().parseAsync(buffer, "")).scene
        }
        if (version !== loadVersion) {
          disposeModelObject(loaded)
          return
        }
        const box = new Box3().setFromObject(loaded)
        const size = box.getSize(new Vector3())
        const center = box.getCenter(new Vector3())
        const scale = 2 / (Math.max(size.x, size.y, size.z) || 1)
        loaded.position.sub(center.multiplyScalar(scale))
        loaded.scale.setScalar(scale)
        resetView()
        model.value = loaded
      } catch (reason) {
        if (version === loadVersion && !abort.signal.aborted) {
          error.value = reason instanceof Error ? reason.message : String(reason)
        }
      }
    }, { immediate: true })

    onBeforeUnmount(() => {
      ++loadVersion
      activeAbort?.abort()
      registerActions?.([])
      disposeModelObject(model.value)
    })

    function onWheel(event: WheelEvent): void {
      if (props.mode === "inline" && !event.ctrlKey && !event.metaKey) event.stopPropagation()
    }

    return {
      model,
      controlsRef,
      error,
      defaultCameraPosition: DEFAULT_CAMERA_POSITION,
      minCameraDistance: MIN_CAMERA_DISTANCE,
      maxCameraDistance: MAX_CAMERA_DISTANCE,
      onWheel,
    }
  },
})
</script>

<template>
  <div
    data-preview-canvas
    class="relative flex w-full items-center justify-center overflow-hidden"
    :class="mode === 'inline' ? 'h-80 min-h-80' : 'min-h-64 flex-1 h-full'"
  >
    <p v-if="error" class="p-4 text-sm text-ui-danger" role="alert">{{ error }}</p>
    <div v-else data-preview-stage class="absolute inset-0 h-full w-full" @wheel.capture="onWheel">
      <TresCanvas clear-color="#18181b" class="h-full w-full">
        <TresPerspectiveCamera :position="defaultCameraPosition" :look-at="[0, 0, 0]" />
        <OrbitControls
          ref="controlsRef"
          make-default
          enable-damping
          :min-distance="minCameraDistance"
          :max-distance="maxCameraDistance"
        />
        <TresAmbientLight :intensity="1.2" />
        <TresDirectionalLight :position="[5, 8, 5]" :intensity="1.5" />
        <TresDirectionalLight :position="[-5, -4, -5]" :intensity="0.5" />
        <TresGridHelper :args="[10, 10, '#3f3f46', '#27272a']" :position="[0, -1, 0]" />
        <primitive v-if="model" :object="model" />
      </TresCanvas>
    </div>
  </div>
</template>
