<script setup lang="ts" generic="T extends string">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue"

const props = defineProps<{
  options: { value: T; label: string }[]
  label: string
  size?: "large" | "small"
}>()
const model = defineModel<T>({ required: true })

const root = ref<HTMLElement>()
const indicator = ref({ left: 0, width: 0, ready: false })

function place() {
  const active = root.value?.querySelector<HTMLElement>('[aria-pressed="true"]')
  if (!active) return
  indicator.value = { left: active.offsetLeft, width: active.offsetWidth, ready: true }
}

let resize: ResizeObserver | undefined
onMounted(() => {
  place()
  resize = new ResizeObserver(place)
  if (root.value) resize.observe(root.value)
})
onBeforeUnmount(() => resize?.disconnect())
watch([model, () => props.options], () => nextTick(place))
</script>

<template>
  <div
    ref="root"
    class="relative flex gap-0.5 rounded-2xl bg-home-fill p-1"
    role="group"
    :aria-label="label"
  >
    <span
      class="absolute inset-y-1 left-0 rounded-xl bg-home-window-solid shadow-[inset_0_0_0_1px_var(--home-edge),0_1px_3px_var(--home-shadow-near)]"
      :class="indicator.ready ? 'opacity-100 transition-[translate,width] duration-350 ease-home motion-reduce:transition-none' : 'opacity-0'"
      :style="{ width: `${indicator.width}px`, translate: `${indicator.left}px 0` }"
      aria-hidden="true"
    />
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      class="relative z-1 inline-flex flex-1 cursor-pointer items-center justify-center gap-[9px] rounded-xl font-[650] whitespace-nowrap text-home-ink-2 transition-colors duration-200 hover:text-home-ink focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ui-focus aria-pressed:text-home-ink"
      :class="size === 'small'
        ? 'h-[34px] px-3.5 text-[14px] max-[360px]:gap-1.5 max-[360px]:px-2.5'
        : 'h-12 px-4 text-[16px] max-[360px]:px-3 max-[360px]:text-[14px]'"
      :aria-pressed="model === option.value"
      @click="model = option.value"
    >
      <slot name="icon" :value="option.value" />
      {{ option.label }}
    </button>
  </div>
</template>
