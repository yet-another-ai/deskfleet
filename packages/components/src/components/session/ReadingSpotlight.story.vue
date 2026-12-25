<script setup lang="ts">
import type { ReadingSpotlightStyle } from "@deskfleet/client/appearance"
import { defineComponent, h, onMounted, onUnmounted, type PropType } from "vue"
import { useAppearanceStore } from "../../stores/appearance.ts"
import AgentMarkdown from "./AgentMarkdown.vue"
import ReadingSpotlight from "./ReadingSpotlight.vue"

const sampleMarkdown = `### Reading with a spotlight

When the Appearance toggle is on, move the pointer across this reply. The highlight box follows the active line or block — the rest of the page stays at normal brightness, matching Nólëbase Spotlight.

This longer paragraph spans several lines on purpose. Hover within it to see line-level highlighting; neighboring headings, lists, and code keep their usual contrast.

#### Why this helps

Long agent replies mix explanations, lists, and code. Marking one unit at a time keeps focus without dimming the transcript.

- Prefer short paragraphs when you can.
- Keep related bullets together.
- Leave code in its own block so the whole sample can light up.

\`\`\`ts
export function greet(name: string): string {
  return \`Hello, \${name}\`
}
\`\`\`

After the code sample, this closing paragraph should pick up the highlight when the pointer returns here.
`

const ReadingSpotlightDemo = defineComponent({
  name: "ReadingSpotlightStoryDemo",
  props: {
    spotlightStyle: { type: String as PropType<ReadingSpotlightStyle>, required: true },
  },
  setup(props) {
    const appearance = useAppearanceStore()
    let prevEnabled = appearance.settings.readingSpotlight
    let prevStyle = appearance.settings.readingSpotlightStyle

    onMounted(() => {
      prevEnabled = appearance.settings.readingSpotlight
      prevStyle = appearance.settings.readingSpotlightStyle
      appearance.settings.readingSpotlight = true
      appearance.settings.readingSpotlightStyle = props.spotlightStyle
      void appearance.initialize()
    })

    onUnmounted(() => {
      appearance.settings.readingSpotlight = prevEnabled
      appearance.settings.readingSpotlightStyle = prevStyle
    })

    return () => h("div", { class: "mx-auto min-h-[80vh] w-full max-w-3xl px-10 py-6 text-[15px] leading-[1.65]" }, [
      h(AgentMarkdown, { text: sampleMarkdown }),
      h(ReadingSpotlight),
    ])
  },
})
</script>

<template>
  <Story title="Domain/Agent Session/ReadingSpotlight" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="Aside">
      <ReadingSpotlightDemo spotlight-style="aside" />
    </Variant>

    <Variant title="Under">
      <ReadingSpotlightDemo spotlight-style="under" />
    </Variant>
  </Story>
</template>
