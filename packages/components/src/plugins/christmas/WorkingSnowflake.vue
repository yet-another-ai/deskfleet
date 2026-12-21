<script setup lang="ts">
import { computed } from "vue"

const props = withDefaults(defineProps<{ size?: number; strokeWidth?: number; ariaLabel?: string }>(), {
  size: 14,
  strokeWidth: 2,
  ariaLabel: undefined,
})

// Add 2px of optical presence so the delicate crystal lines match LoaderCircle's weight.
const visualSize = computed(() => props.size + 2)
const visualStrokeWidth = computed(() => Math.max(props.strokeWidth, 2))
const arms = [0, 60, 120, 180, 240, 300] as const
</script>

<template>
  <svg
    :width="visualSize"
    :height="visualSize"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="visualStrokeWidth"
    stroke-linecap="round"
    stroke-linejoin="round"
    class="working-snowflake shrink-0"
    data-working-snowflake
    :role="props.ariaLabel ? 'img' : undefined"
    :aria-label="props.ariaLabel"
    :aria-hidden="props.ariaLabel ? undefined : true"
  >
    <g class="working-snowflake-crystal">
      <polygon
        class="working-snowflake-core"
        points="12,8.6 14.94,10.3 14.94,13.7 12,15.4 9.06,13.7 9.06,10.3"
        :stroke-width="Math.max(1.75, visualStrokeWidth - 0.15)"
      />
      <g v-for="angle in arms" :key="angle" :transform="`rotate(${angle} 12 12)`">
        <path class="working-snowflake-axis" d="M12 8.6 L12 1.4" pathLength="1" />
        <path class="working-snowflake-branch" d="M12 5.4 L14.77 3.8" pathLength="1" />
        <path class="working-snowflake-branch" d="M12 5.4 L9.23 3.8" pathLength="1" />
      </g>
    </g>
  </svg>
</template>

<style scoped>
.working-snowflake {
  --snowflake-cycle: 2.5s;
  overflow: visible;
}

.working-snowflake-crystal {
  transform-box: view-box;
  transform-origin: 12px 12px;
  animation: working-snowflake-fade var(--snowflake-cycle) cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.working-snowflake-core {
  transform-box: view-box;
  transform-origin: 12px 12px;
  animation: working-snowflake-core var(--snowflake-cycle) cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.working-snowflake-axis {
  stroke-dasharray: 1 1.2;
  stroke-dashoffset: 1.05;
  animation: working-snowflake-axis var(--snowflake-cycle) cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

.working-snowflake-branch {
  stroke-dasharray: 1 1.2;
  stroke-dashoffset: 1.05;
  animation: working-snowflake-branch var(--snowflake-cycle) cubic-bezier(0.22, 1, 0.36, 1) infinite;
}

@keyframes working-snowflake-core {
  0% {
    opacity: 0;
    transform: scale(0.15);
  }
  16%, 94% {
    opacity: 1;
    transform: scale(1);
  }
  96%, 100% {
    opacity: 0;
    transform: scale(0.15);
  }
}

@keyframes working-snowflake-axis {
  0%, 10% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
  14% {
    opacity: 1;
  }
  44%, 94% {
    opacity: 1;
    stroke-dashoffset: 0;
  }
  96%, 100% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
}

@keyframes working-snowflake-branch {
  0%, 28% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
  32% {
    opacity: 1;
  }
  62%, 94% {
    opacity: 1;
    stroke-dashoffset: 0;
  }
  96%, 100% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
}

@keyframes working-snowflake-fade {
  0%, 78% {
    opacity: 1;
    transform: scale(1);
  }
  95%, 100% {
    opacity: 0;
    transform: scale(1.04);
  }
}

@media (prefers-reduced-motion: reduce) {
  .working-snowflake-crystal {
    animation: working-snowflake-reduced 6s ease-in-out infinite;
  }

  .working-snowflake-core {
    animation: none;
    opacity: 1;
    transform: scale(1);
  }

  .working-snowflake-axis,
  .working-snowflake-branch {
    animation: none;
    opacity: 1;
    stroke-dasharray: none;
    stroke-dashoffset: 0;
  }
}

@keyframes working-snowflake-reduced {
  0%, 100% {
    opacity: 0.45;
  }
  50% {
    opacity: 1;
  }
}
</style>
