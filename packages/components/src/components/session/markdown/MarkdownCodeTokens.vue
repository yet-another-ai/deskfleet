<script setup lang="ts">
import type { ThemedToken } from "shiki/core"
import { useTemplateRef, watchPostEffect } from "vue"
import { highlighter } from "../../../services/code-highlight.ts"

const props = defineProps<{ tokens?: readonly ThemedToken[]; code?: string; language?: string }>()
const chunk = useTemplateRef<HTMLElement>("chunk")

// Historical fences only need the resulting spans. Release the tokenizer
// output immediately. Streaming fences supply one immutable chunk at a time.
watchPostEffect(() => {
  const parent = chunk.value
  if (!parent) return
  const fragment = document.createDocumentFragment()
  function append(tokens: readonly ThemedToken[]) {
    for (const token of tokens) {
      if (token.content === "\n") {
        fragment.append(document.createElement("br"))
        continue
      }
      const span = document.createElement("span")
      span.textContent = token.content
      for (const [key, value] of Object.entries(token.htmlStyle ?? {})) span.style.setProperty(key, value)
      fragment.append(span)
    }
  }
  if (props.tokens) append(props.tokens)
  else if (props.code && props.language) {
    const { tokens } = highlighter.codeToTokens(props.code, {
      lang: props.language, themes: { light: "github-light", dark: "github-dark" }, defaultColor: false,
    })
    for (const [i, line] of tokens.entries()) {
      if (i) fragment.append(document.createElement("br"))
      append(line)
    }
  }
  parent.replaceChildren(fragment)
})
</script>

<template>
  <span ref="chunk" />
</template>
