<script setup lang="ts">
import { useElementOverflow } from "@vueuse/core"
import { useTemplateRef } from "vue"

const title = useTemplateRef<HTMLElement>("title")
const { isXOverflowed } = useElementOverflow(title, { observeMutation: true })
</script>

<template>
  <span ref="title" class="min-w-0 overflow-hidden whitespace-nowrap" :class="isXOverflowed && '[mask-image:linear-gradient(to_right,#000_calc(100%-16px),transparent)]'"><slot /></span>
</template>
