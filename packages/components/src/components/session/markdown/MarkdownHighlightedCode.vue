<script setup lang="ts">
import { ShikiStreamTokenizer } from "@shikijs/stream"
import { watchImmediate } from "@vueuse/core"
import type { ThemedToken } from "shiki/core"
import { computed, onBeforeUnmount, shallowRef } from "vue"
import { canHighlight, highlighter } from "../../../services/code-highlight.ts"
import MarkdownCodeTokens from "./MarkdownCodeTokens.vue"

const props = defineProps<{ code: string; language: string }>()

// Completed chunks retain their identity, so Vue only renders the changing tail.
const TOKEN_CHUNK_SIZE = 256
const stableChunks = shallowRef<ThemedToken[][]>([])
const unstableTokens = shallowRef<ThemedToken[]>([])
let tokenizer: ShikiStreamTokenizer | null = null
let tokenizedCode = ""
let currentLang = ""

const hasHighlightedTokens = computed(() =>
  canHighlight(props.language) && (stableChunks.value.length > 0 || unstableTokens.value.length > 0),
)

function appendStableTokens(tokens: ThemedToken[]): void {
  if (!tokens.length) return
  const chunks = stableChunks.value.slice()
  let offset = 0
  const tail = chunks.at(-1)
  if (tail && tail.length < TOKEN_CHUNK_SIZE) {
    offset = Math.min(TOKEN_CHUNK_SIZE - tail.length, tokens.length)
    chunks[chunks.length - 1] = [...tail, ...tokens.slice(0, offset)]
  }
  for (; offset < tokens.length; offset += TOKEN_CHUNK_SIZE) {
    chunks.push(tokens.slice(offset, offset + TOKEN_CHUNK_SIZE))
  }
  stableChunks.value = chunks
}

function syncTokens(nextCode: string, lang: string): void {
  if (!canHighlight(lang)) {
    tokenizer?.clear()
    tokenizer = null
    tokenizedCode = ""
    currentLang = lang
    stableChunks.value = []
    unstableTokens.value = []
    return
  }
  if (!tokenizer || currentLang !== lang || !nextCode.startsWith(tokenizedCode)) {
    currentLang = lang
    tokenizer = new ShikiStreamTokenizer({
      highlighter,
      lang,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    })
    tokenizedCode = ""
    stableChunks.value = []
    unstableTokens.value = []
  }
  const delta = nextCode.slice(tokenizedCode.length)
  if (!delta && tokenizedCode.length > 0) return
  tokenizedCode = nextCode
  const activeTokenizer = tokenizer
  void activeTokenizer.enqueue(delta).then(({ stable, unstable }) => {
    if (tokenizer !== activeTokenizer) return
    appendStableTokens(stable)
    unstableTokens.value = unstable
  })
}

watchImmediate([() => props.code, () => props.language], ([code, lang]) => syncTokens(code, lang))

onBeforeUnmount(() => {
  tokenizer?.clear()
  tokenizer = null
})
</script>

<template>
  <code v-if="hasHighlightedTokens"><span class="shiki-stream-stable"><MarkdownCodeTokens
    v-for="(chunk, index) in stableChunks"
    :key="index"
    :tokens="chunk"
  /></span><MarkdownCodeTokens class="shiki-stream-unstable" :tokens="unstableTokens" /></code><code v-else>{{ code }}</code>
</template>
