<script setup lang="ts">
import BrandLogo from "./BrandLogo.vue"

interface BrandLogoState {
  size: number
  decorative: boolean
  theme: "" | "auto" | "default" | "christmas"
}

function makeState(overrides: Partial<BrandLogoState> = {}): BrandLogoState {
  return {
    size: 32,
    decorative: false,
    theme: "",
    ...overrides,
  }
}

const themeOptions = {
  "": "(active)",
  auto: "auto",
  default: "default",
  christmas: "christmas",
}
</script>

<template>
  <Story title="Foundational/Display & Badges/BrandLogo">
    <Variant title="Default" :init-state="() => makeState()" auto-props-disabled>
      <template #default="{ state }">
        <BrandLogo
          :size="state.size"
          :decorative="state.decorative"
          :theme="state.theme || undefined"
        />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.size" title="Size" :min="12" :max="128" :step="4" />
        <HstCheckbox v-model="state.decorative" title="Decorative" />
        <HstSelect v-model="state.theme" title="Theme" :options="themeOptions" />
      </template>
    </Variant>

    <Variant title="Christmas" :init-state="() => makeState({ size: 64, theme: 'christmas' })" auto-props-disabled>
      <template #default="{ state }">
        <BrandLogo
          :size="state.size"
          :decorative="state.decorative"
          :theme="state.theme || undefined"
        />
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.size" title="Size" :min="12" :max="128" :step="4" />
        <HstCheckbox v-model="state.decorative" title="Decorative" />
        <HstSelect v-model="state.theme" title="Theme" :options="themeOptions" />
      </template>
    </Variant>

    <Variant title="Sizes Showcase" auto-props-disabled>
      <div class="flex items-center gap-4">
        <BrandLogo :size="16" />
        <BrandLogo :size="24" />
        <BrandLogo :size="32" />
        <BrandLogo :size="48" />
        <BrandLogo :size="64" />
      </div>
    </Variant>
  </Story>
</template>
