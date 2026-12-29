<script setup lang="ts">
defineProps<{ value: number | undefined; label: string; danger?: boolean }>()
</script>

<template>
  <progress
    v-if="value !== undefined"
    class="transfer-progress h-1 flex-1"
    :class="danger && 'transfer-progress-danger'"
    max="100"
    :value="value"
    :aria-label="label"
    role="progressbar"
    :aria-valuenow="value"
    aria-valuemin="0"
    aria-valuemax="100"
  />
  <div v-else class="transfer-progress-track h-1 flex-1" aria-hidden="true"><div class="transfer-progress-waiting" /></div>
</template>

<style scoped>
.transfer-progress {
  appearance: none;
  border: 0 solid;
  overflow: clip;
  border-radius: 999px;
  inline-size: 100%;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
}

.transfer-progress::-webkit-progress-bar {
  background: transparent;
}

.transfer-progress::-webkit-progress-value {
  background: var(--transfer-fill, var(--ui-color-accent));
  border-radius: 999px;
  transition: inline-size 0.3s ease;
}

.transfer-progress::-moz-progress-bar {
  background: var(--transfer-fill, var(--ui-color-accent));
  border-radius: 999px;
}

.transfer-progress-danger {
  --transfer-fill: var(--ui-color-danger);
}

.transfer-progress-track {
  overflow: hidden;
  border-radius: 999px;
  background: var(--ui-color-hover, color-mix(in srgb, currentColor 12%, transparent));
  container-type: inline-size;
}

.transfer-progress-waiting {
  inline-size: 35%;
  block-size: 100%;
  border-radius: inherit;
  background: var(--ui-color-accent);
  animation: transfer-progress-indeterminate 1.4s infinite linear;
}

@keyframes transfer-progress-indeterminate {
  from {
    translate: -100%;
  }
  to {
    translate: 100cqi;
  }
}

@media (prefers-reduced-motion: reduce) {
  .transfer-progress::-webkit-progress-value {
    transition: none;
  }

  .transfer-progress-waiting {
    animation-duration: 10s;
  }
}
</style>
