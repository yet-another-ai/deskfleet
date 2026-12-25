<script setup lang="ts">
import { defineComponent, h, ref } from "vue"
import { useSpring } from "../../composables/useSpring.ts"
import SpringMotion from "./SpringMotion.vue"
import UiButton from "./UiButton.vue"

interface RedirectState {
  duration: number
  bounce: number
}

interface InertiaState {
  duration: number
}

const RedirectAndDragDemo = defineComponent({
  props: {
    duration: { type: Number, default: 0.5 },
    bounce: { type: Number, default: 0.16 },
  },
  setup(props) {
    const motion = ref<InstanceType<typeof SpringMotion> | null>(null)
    const target = ref(0)
    const dragging = ref(false)
    let pointer: { id: number; x: number; position: number } | undefined

    function start(event: PointerEvent) {
      if (event.button !== 0 || pointer || !motion.value) return
      pointer = { id: event.pointerId, x: event.clientX, position: motion.value.position }
      dragging.value = true
      motion.value.startDrag(event.timeStamp / 1000)
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    }

    function move(event: PointerEvent) {
      if (pointer?.id !== event.pointerId) return
      motion.value?.dragTo(pointer.position + event.clientX - pointer.x, event.timeStamp / 1000)
    }

    function end(event: PointerEvent) {
      if (pointer?.id !== event.pointerId) return
      pointer = undefined
      dragging.value = false
      motion.value?.endDrag(event.timeStamp / 1000, "spring")
    }

    const points = [
      { value: 0, label: "Left" },
      { value: 144, label: "Center" },
      { value: 288, label: "Right" },
    ] as const

    return () => h("section", { class: "w-[25rem] max-w-full space-y-4" }, [
      h("div", [
        h("h2", { class: "m-0 text-base font-semibold" }, "Redirect or catch a moving spring"),
        h("p", { class: "mb-0 mt-2 text-sm text-ui-text-muted" }, "Switch targets rapidly, or drag the dot and release it. Position and velocity continue through each interruption."),
      ]),
      h("div", { class: "flex gap-2" }, points.map(point => h(UiButton, {
        key: point.value,
        variant: target.value === point.value ? "primary" : "default",
        "aria-pressed": target.value === point.value,
        onClick: () => { target.value = point.value },
      }, { default: () => point.label }))),
      h(SpringMotion, {
        ref: motion,
        key: `${props.duration}:${props.bounce}`,
        initial: 0,
        target: target.value,
        duration: props.duration,
        bounce: props.bounce,
      }, {
        default: ({ position, velocity, active }: { position: number; velocity: number; active: boolean }) => [
          h("div", { class: "relative h-36 overflow-hidden rounded-xl border border-ui-border bg-ui-surface" }, [
            h("div", { class: "absolute left-8 top-18 h-px w-72 bg-ui-border" }),
            h("span", {
              class: "absolute left-8 top-7 h-22 border-l border-dashed border-ui-accent/50",
              style: { transform: `translateX(${target.value}px)` },
            }),
            h("button", {
              type: "button",
              "aria-label": "Drag spring position",
              class: [
                "absolute left-4 top-14 h-8 w-8 touch-none rounded-full bg-ui-accent shadow-ui-card outline-none focus-visible:ring-2 focus-visible:ring-ui-focus",
                dragging.value ? "cursor-grabbing" : "cursor-grab",
              ],
              style: { transform: `translateX(${position}px)` },
              onPointerdown: start,
              onPointermove: move,
              onPointerup: end,
              onPointercancel: end,
              onLostpointercapture: end,
              onKeydown: (event: KeyboardEvent) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault()
                  target.value = 0
                } else if (event.key === "ArrowRight") {
                  event.preventDefault()
                  target.value = 288
                }
              },
            }),
          ]),
          h("dl", { class: "m-0 flex flex-wrap gap-x-5 gap-y-2 font-mono text-xs text-ui-text-muted" }, [
            h("div", [h("dt", { class: "inline" }, "Position "), h("dd", { class: "m-0 inline" }, `${position.toFixed(1)} px`)]),
            h("div", [h("dt", { class: "inline" }, "Velocity "), h("dd", { class: "m-0 inline" }, `${velocity.toFixed(1)} px/s`)]),
            h("div", [h("dt", { class: "sr-only" }, "State"), h("dd", { class: "m-0" }, dragging.value ? "Dragging" : active ? "Moving" : "At rest")]),
          ]),
        ],
      }),
    ])
  },
})

const InertiaCanvas = defineComponent({
  props: {
    duration: { type: Number, default: 0.5 },
  },
  setup(props) {
    const x = useSpring(0, { duration: props.duration, bounce: 0 })
    const y = useSpring(0, { duration: props.duration, bounce: 0 })
    let pointer: { id: number; x: number; y: number; originX: number; originY: number } | undefined

    function start(event: PointerEvent) {
      if (event.button !== 0 || pointer) return
      pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, originX: x.position.value, originY: y.position.value }
      x.startDrag(event.timeStamp / 1000)
      y.startDrag(event.timeStamp / 1000)
      ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
    }

    function move(event: PointerEvent) {
      if (pointer?.id !== event.pointerId) return
      x.dragTo(pointer.originX + event.clientX - pointer.x, event.timeStamp / 1000)
      y.dragTo(pointer.originY + event.clientY - pointer.y, event.timeStamp / 1000)
    }

    function end(event: PointerEvent) {
      if (pointer?.id !== event.pointerId) return
      pointer = undefined
      x.endDrag(event.timeStamp / 1000, "inertia")
      y.endDrag(event.timeStamp / 1000, "inertia")
    }

    function center() {
      x.setTarget(0)
      y.setTarget(0)
    }

    return () => h("section", { class: "w-[30rem] max-w-full space-y-4" }, [
      h("div", { class: "flex items-start justify-between gap-3" }, [
        h("div", [
          h("h2", { class: "m-0 text-base font-semibold" }, "Drag a canvas, then let it coast"),
          h("p", { class: "mb-0 mt-2 text-sm text-ui-text-muted" }, "Release while moving to keep momentum. Catch the canvas to interrupt it; pause before releasing to stop in place."),
        ]),
        h(UiButton, { onClick: center }, { default: () => "Center" }),
      ]),
      h("div", {
        class: [
          "relative h-64 touch-none overflow-hidden rounded-xl border border-ui-border bg-ui-surface select-none",
          x.isDragging.value ? "cursor-grabbing" : "cursor-grab",
        ],
        style: {
          backgroundImage: "radial-gradient(circle, var(--ui-color-border) 1px, transparent 1px)",
          backgroundSize: "24px 24px",
          backgroundPosition: `${x.position.value}px ${y.position.value}px`,
        },
        onPointerdown: start,
        onPointermove: move,
        onPointerup: end,
        onPointercancel: end,
        onLostpointercapture: end,
      }, [
        h("div", {
          class: "pointer-events-none absolute left-1/2 top-1/2 flex h-20 w-32 items-center justify-center rounded-xl border border-ui-border bg-ui-canvas text-sm font-medium shadow-ui-card",
          style: { transform: `translate(calc(-50% + ${x.position.value}px), calc(-50% + ${y.position.value}px))` },
        }, "Canvas origin"),
      ]),
      h("p", { class: "m-0 font-mono text-xs text-ui-text-muted" },
        `x ${x.position.value.toFixed(1)} · y ${y.position.value.toFixed(1)} px · speed ${Math.hypot(x.velocity.value, y.velocity.value).toFixed(1)} px/s · ${x.isDragging.value ? "Dragging" : x.isActive.value || y.isActive.value ? "Coasting" : "At rest"}`),
    ])
  },
})

function initRedirectState(): RedirectState {
  return { duration: 0.5, bounce: 0.16 }
}

function initInertiaState(): InertiaState {
  return { duration: 0.5 }
}
</script>

<template>
  <Story title="Foundational/Motion/SpringMotion">
    <Variant title="Redirect And Drag" :init-state="initRedirectState" auto-props-disabled>
      <template #default="{ state }">
        <RedirectAndDragDemo
          :key="`${state.duration}:${state.bounce}`"
          :duration="state.duration"
          :bounce="state.bounce"
        />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.duration" title="Duration" :min="0.1" :max="1.5" :step="0.05" />
        <HstSlider v-model="state.bounce" title="Bounce" :min="0" :max="0.9" :step="0.01" />
      </template>
    </Variant>

    <Variant title="Inertial Canvas" :init-state="initInertiaState" auto-props-disabled>
      <template #default="{ state }">
        <InertiaCanvas :key="state.duration" :duration="state.duration" />
      </template>
      <template #controls="{ state }">
        <HstSlider v-model="state.duration" title="Duration" :min="0.1" :max="1.5" :step="0.05" />
      </template>
    </Variant>
  </Story>
</template>
