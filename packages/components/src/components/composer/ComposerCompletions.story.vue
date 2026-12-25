<script setup lang="ts">
import ComposerCompletions from "./ComposerCompletions.vue"
import type { ComposerCandidate } from "./useComposerCompletions.ts"

const sampleReferenceCandidates: ComposerCandidate[] = [
  {
    key: "file:UiButton.vue",
    kind: "file",
    name: "UiButton.vue",
    description: "packages/components/src/components/common/UiButton.vue",
    token: "@packages/components/src/components/common/UiButton.vue",
  },
  {
    key: "file:SessionComposer.vue",
    kind: "file",
    name: "SessionComposer.vue",
    description: "packages/components/src/components/composer/SessionComposer.vue",
    token: "@packages/components/src/components/composer/SessionComposer.vue",
  },
  {
    key: "session:sess-1",
    kind: "session",
    name: "Add Story for UI components",
    description: "deskfleet-monorepo",
    token: "@session:sess-1",
  },
]

const sampleSkillCandidates: ComposerCandidate[] = [
  {
    key: "skill:rust-skills",
    kind: "skill",
    name: "rust-skills",
    description: "Comprehensive Rust coding guidelines",
    token: "$rust-skills",
  },
  {
    key: "skill:vueuse-functions",
    kind: "skill",
    name: "vueuse-functions",
    description: "Apply VueUse composables cleanly",
    token: "$vueuse-functions",
  },
]

const sampleCommandCandidates: ComposerCandidate[] = [
  {
    key: "command:review",
    kind: "command",
    name: "/review",
    description: "Review pending git changes for bugs and style issues",
    token: "/review",
  },
  {
    key: "command:compact",
    kind: "command",
    name: "/compact",
    description: "Summarize conversation context",
    token: "/compact",
  },
]

const sampleShortcutCandidates: ComposerCandidate[] = [
  {
    key: "command:review",
    kind: "command",
    name: "/review",
    description: "Review pending git changes for bugs and style issues",
    token: "/review",
  },
  {
    key: "snippet:release",
    kind: "snippet",
    name: "/release",
    description: "Draft release notes from the merged changes",
    token: "/release",
    insert: "Draft release notes from the merged changes.",
  },
]

interface CompletionsState {
  selected: number
  loading: boolean
  truncated: boolean
}

function makeState(overrides: Partial<CompletionsState> = {}): CompletionsState {
  return {
    selected: 0,
    loading: false,
    truncated: false,
    ...overrides,
  }
}
</script>

<template>
  <Story title="Interactive & Collapsible/Pickers & Menus/ComposerCompletions" auto-props-disabled>
    <Variant title="File And Session References" :init-state="() => makeState({ selected: 0 })">
      <template #default="{ state }">
        <div class="relative mt-64 w-full max-w-xl">
          <ComposerCompletions
            id="story-completions"
            :candidates="sampleReferenceCandidates"
            :selected="state.selected"
            :loading="state.loading"
            :truncated="state.truncated"
            kind="reference"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.selected" title="Selected Index" />
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstCheckbox v-model="state.truncated" title="Truncated" />
      </template>
    </Variant>

    <Variant title="Skills List" :init-state="() => makeState({ selected: 1 })">
      <template #default="{ state }">
        <div class="relative mt-64 w-full max-w-xl">
          <ComposerCompletions
            id="story-completions"
            :candidates="sampleSkillCandidates"
            :selected="state.selected"
            :loading="state.loading"
            :truncated="state.truncated"
            kind="skill"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.selected" title="Selected Index" />
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstCheckbox v-model="state.truncated" title="Truncated" />
      </template>
    </Variant>

    <Variant title="Slash Commands" :init-state="() => makeState({ selected: 0 })">
      <template #default="{ state }">
        <div class="relative mt-64 w-full max-w-xl">
          <ComposerCompletions
            id="story-completions"
            :candidates="sampleCommandCandidates"
            :selected="state.selected"
            :loading="state.loading"
            :truncated="state.truncated"
            kind="command"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.selected" title="Selected Index" />
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstCheckbox v-model="state.truncated" title="Truncated" />
      </template>
    </Variant>

    <Variant title="Commands And Prompt Snippets" :init-state="() => makeState({ selected: 1 })">
      <template #default="{ state }">
        <div class="relative mt-64 w-full max-w-xl">
          <ComposerCompletions
            id="story-completions"
            :candidates="sampleShortcutCandidates"
            :selected="state.selected"
            :loading="state.loading"
            :truncated="state.truncated"
            kind="command"
          />
        </div>
      </template>
      <template #controls="{ state }">
        <HstNumber v-model="state.selected" title="Selected Index" />
        <HstCheckbox v-model="state.loading" title="Loading" />
        <HstCheckbox v-model="state.truncated" title="Truncated" />
      </template>
    </Variant>
  </Story>
</template>
