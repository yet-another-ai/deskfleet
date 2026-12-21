<script setup lang="ts">
const props = withDefaults(defineProps<{ size?: number; strokeWidth?: number; ariaLabel?: string }>(), {
  size: 14,
  strokeWidth: 1.75,
  ariaLabel: undefined,
})

const arms = [0, 60, 120, 180, 240, 300] as const
</script>

<template>
  <svg
    :width="props.size"
    :height="props.size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    :stroke-width="props.strokeWidth"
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
        points="12,9.4 14.25,10.7 14.25,13.3 12,14.6 9.75,13.3 9.75,10.7"
        :stroke-width="Math.max(1.35, props.strokeWidth - 0.35)"
      />
      <g v-for="angle in arms" :key="angle" :transform="`rotate(${angle} 12 12)`">
        <path class="working-snowflake-axis" d="M12 9.4 L12 2.2" pathLength="1" />
        <path class="working-snowflake-branch" d="M12 6.2 L14.25 4.9" pathLength="1" />
        <path class="working-snowflake-branch" d="M12 6.2 L9.75 4.9" pathLength="1" />
      </g>
    </g>
  </svg>
</template>

<style scoped>
.working-snowflake {
  --snowflake-cycle: 2.3s;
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
  18%, 94% {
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
  48%, 94% {
    opacity: 1;
    stroke-dashoffset: 0;
  }
  96%, 100% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
}

@keyframes working-snowflake-branch {
  0%, 30% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
  34% {
    opacity: 1;
  }
  66%, 94% {
    opacity: 1;
    stroke-dashoffset: 0;
  }
  96%, 100% {
    opacity: 0;
    stroke-dashoffset: 1.05;
  }
}

@keyframes working-snowflake-fade {
  0%, 72% {
    opacity: 1;
    transform: scale(1);
  }
  94%, 100% {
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
