<script lang="ts">
import { setCustomComponents } from "markstream-vue"
import { agentMarkdownParseOptions, createAgentMarkdownParser } from "../../services/agent-markdown.ts"
import MarkdownCodeBlock from "./markdown/MarkdownCodeBlock.vue"
import MarkdownImageNode from "./markdown/MarkdownImageNode.vue"
import MarkdownLinkNode from "./markdown/MarkdownLinkNode.vue"
import MarkdownMathBlock from "./markdown/MarkdownMathBlock.vue"
import MarkdownMathInline from "./markdown/MarkdownMathInline.vue"

const CUSTOM_ID = "deskfleet-markdown"

// Registration invalidates every renderer's parser cache; run once per module,
// not when a new message mounts or a folded response is opened.
setCustomComponents(CUSTOM_ID, {
  code_block: MarkdownCodeBlock,
  // markstream-vue emits a dedicated 'mermaid' AST node for ```mermaid fences;
  // route it through MarkdownCodeBlock so plugin-registered codeLanguages resolve uniformly.
  mermaid: MarkdownCodeBlock,
  math_block: MarkdownMathBlock,
  math_inline: MarkdownMathInline,
  image: MarkdownImageNode,
  link: MarkdownLinkNode,
})

// Final parses clear their document state. Only streams need a private parser.
const parseCompleted = createAgentMarkdownParser("deskfleet-completed")
</script>

<script setup lang="ts">
import { useUiShell } from "../../core/container.ts"
import { usePlatformClient } from "../../composables/usePlatformClient.ts"
import { textPageSize, useConversationText } from "../../composables/useConversationText.ts"
import { pagedConversationKey } from "../../composables/useConversationViewport.ts"
import { markdownLiveNodes } from "../../services/conversation-layout.ts"
import { watchImmediate } from "@vueuse/core"
import { MarkdownRender } from "markstream-vue"
import { computed, inject, onBeforeUnmount, provide, reactive, ref, useId } from "vue"
import { useI18n } from "vue-i18n"
import { agentResourceContextKey, canStreamResource, type AgentResourceContext } from "../../services/agent-resources.ts"
import { conversationEntryIdKey, previewKindFromMime, previewKindFromUri, sessionConversationLinkKey } from "../../services/preview.ts"
import { usePreviewActions } from "../../stores/previews.ts"
import { markdownHostKey, type LoadedImage } from "./markdown/context.ts"
import AgentResourceViewer from "./AgentResourceViewer.vue"
import AgentTextWindow from "./AgentTextWindow.vue"
import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"

const client = usePlatformClient()
const uiShell = useUiShell()

const props = defineProps<{ text: string; final?: boolean; api?: FilesApi; basePath?: string }>()
const parserId = useId()
const parser = computed(() => props.final === false ? createAgentMarkdownParser(parserId) : parseCompleted)
const nodes = computed(() => parser.value(props.text, props.final ?? true))
const { expanded, conversation } = useConversationText()
const paged = inject(pagedConversationKey, undefined)
// Choose the light renderer only for history. A streaming answer must
// keep its paragraph elements when its work folds on completion.
const historical = computed<boolean>(previous => previous !== false && !!paged?.value && props.final !== false)
const prose = computed(() => {
  if (!historical.value) return
  const paragraphs: { tag: "strong" | "em" | "code" | "span"; text: string }[][] = []
  for (const node of nodes.value) {
    if (node.type !== "paragraph" || !Array.isArray(node.children)) return
    const runs: typeof paragraphs[number] = []
    for (const child of node.children) {
      if (child.type === "text" && !child.center) runs.push({ tag: "span", text: child.content })
      else if (child.type === "inline_code") runs.push({ tag: "code", text: child.code })
      else if ((child.type === "strong" || child.type === "emphasis") && child.children?.length === 1 && child.children[0]?.type === "text") {
        runs.push({ tag: child.type === "strong" ? "strong" : "em", text: child.children[0].content })
      }
      else return
    }
    paragraphs.push(runs)
  }
  return paragraphs
})
// A Session keeps every loaded Markdown block in flow. A second moving
// window inside the reply would change paragraph offsets as the reader scrolls.
// Keep the existing explicit text pages for very large unformatted logs.
const plain = computed(() => {
  if (!conversation || props.final === false || props.text.length <= textPageSize || nodes.value.length !== 1) return false
  const node = nodes.value[0]
  return node?.type === "paragraph" && Array.isArray(node.children) && node.children.length === 1
    && node.children[0]?.type === "text" && node.children[0].content === props.text
})
const { t } = useI18n()
const { openResourceFromAction } = usePreviewActions()
const injectedEntryId = inject(conversationEntryIdKey, computed(() => undefined))
const context = inject(agentResourceContextKey, computed(() => undefined))
const openLoopbackLink = inject(sessionConversationLinkKey, undefined)
const error = ref<string>()
const resource = ref<FileResourceRequest>()
const files = computed(() => props.api ?? client.files)

const images = reactive(new Map<string, LoadedImage>())
const diagramIds = new Map<string, string>()
let nextDiagramId = 0
let contextKey = ""
let loadedFiles: FilesApi | undefined
let disposed = false

function release(uri: string): void {
  const image = images.get(uri)
  if (image?.url) URL.revokeObjectURL(image.url)
  images.delete(uri)
}

function resourceRequest(current: AgentResourceContext, uri: string): FileResourceRequest {
  const request: FileResourceRequest = { ...current, target: { ...current.target }, uri }
  if (props.basePath) request.basePath = props.basePath
  return request
}

function load(uri: string, refCount = 1): void {
  const existing = images.get(uri)
  const value: LoadedImage = reactive({ refCount: existing?.refCount ?? refCount })
  images.set(uri, value)
  const current = context.value
  const api = files.value
  if (!api || !current) {
    value.error = t("files.resourceUnavailable")
    return
  }
  const request = resourceRequest(current, uri)
  value.request = request
  if (canStreamResource(api, request)) {
    value.stream = true
    return
  }
  void api.readResource(request).then(result => {
    if (disposed || images.get(uri) !== value) return
    const mime = result.mimeType?.split(";", 1)[0]?.trim().toLowerCase()
    value.kind = !mime || mime === "application/octet-stream"
      ? previewKindFromUri(result.name, undefined, uiShell)
      : previewKindFromMime(mime, uiShell)
    if (!value.kind) {
      throw new Error(t("files.previewUnavailable"))
    }
    value.mimeType = result.mimeType
    value.data = result.data
    value.canOpen = result.canOpen
    value.url = URL.createObjectURL(new Blob([new Uint8Array(result.data)], { type: result.mimeType }))
  }).catch(reason => {
    if (images.get(uri) === value) value.error = reason instanceof Error ? reason.message : String(reason)
  })
}

watchImmediate([context, files, () => props.basePath], ([current, currentFiles, basePath]) => {
  const key = JSON.stringify([current, basePath])
  if (contextKey === key && loadedFiles === currentFiles) return
  const retainedEntries = [...images.entries()].filter(([, img]) => img.refCount > 0)
  for (const uri of images.keys()) release(uri)
  contextKey = key
  loadedFiles = currentFiles
  error.value = undefined
  resource.value = undefined
  for (const [uri, img] of retainedEntries) {
    load(uri, img.refCount)
  }
})

provide(markdownHostKey, {
  files,
  useImage: (uri: string) => images.get(uri),
  retainImage: (uri: string) => {
    const existing = images.get(uri)
    if (existing) {
      existing.refCount++
    } else {
      load(uri, 1)
    }
  },
  releaseImage: (uri: string) => {
    const existing = images.get(uri)
    if (!existing) return
    existing.refCount--
    if (existing.refCount <= 0) {
      release(uri)
    }
  },
  allocateDiagramId: (indexKey: string) => {
    const existing = diagramIds.get(indexKey)
    if (existing !== undefined) return existing
    const id = String(nextDiagramId++)
    diagramIds.set(indexKey, id)
    return id
  },
})

async function click(event: MouseEvent): Promise<void> {
  const target = event.target instanceof Element ? event.target : null
  const copyButton = target?.closest<HTMLButtonElement>("[data-math-copy], [data-code-copy]")
  if (copyButton) {
    event.preventDefault()
    try { await navigator.clipboard.writeText(copyButton.dataset.mathCopy ?? copyButton.dataset.codeCopy ?? "") } catch { return }
    const setCopied = (copied: boolean) => {
      if (copied) copyButton.dataset.copied = "true"; else delete copyButton.dataset.copied
      const label = t(copied ? "common.copied" : "common.copy")
      copyButton.setAttribute("aria-label", label); copyButton.title = label
    }
    setCopied(true)
    setTimeout(() => { if (!disposed) setCopied(false) }, 1500)
    return
  }
  const retry = target?.closest<HTMLButtonElement>("[data-resource-retry]")
  if (retry?.dataset.resourceRetry) {
    event.preventDefault()
    const uri = retry.dataset.resourceRetry
    const refCount = images.get(uri)?.refCount ?? 1
    release(uri)
    load(uri, refCount)
    return
  }
  const link = target?.closest<HTMLAnchorElement>("a[data-resource-link]")
  if (!link) {
    if (event.button === 0) interceptLoopback(event, target)
    return
  }
  event.preventDefault()
  if (!files.value || !context.value) { error.value = t("files.resourceUnavailable"); return }
  error.value = undefined
  const uri = link.dataset.resourceLink!
  const entryId = injectedEntryId.value
  const nextResource = resourceRequest(context.value, uri)
  const rawName = uri.replace(/[?#].*$/u, "").split(/[\\/]/u).filter(Boolean).at(-1)
  let fileName = rawName
  if (rawName) {
    try { fileName = decodeURIComponent(rawName) } catch { fileName = rawName }
  }
  const title = link.getAttribute("title") || link.textContent?.trim() || fileName || undefined
  if (openResourceFromAction({
    request: nextResource,
    ...(title ? { title } : {}),
    source: {
      sessionId: context.value.sessionId,
      ...(entryId ? { entryId } : {}),
    },
  })) return
  resource.value = nextResource
}

function interceptLoopback(event: MouseEvent, target: EventTarget | null): void {
  const href = (target instanceof Element ? target : null)?.closest<HTMLAnchorElement>("a[href]:not([data-resource-link])")?.getAttribute("href")
  if (href && openLoopbackLink?.(href)) event.preventDefault()
}

onBeforeUnmount(() => {
  disposed = true
  for (const uri of images.keys()) release(uri)
})
</script>

<template>
  <div>
    <div class="ui-markdown" data-reading-surface @click="click" @auxclick="$event.button === 1 && interceptLoopback($event, $event.target)">
      <!-- Chat updates already arrive incrementally; do not queue another delayed reveal. -->
      <AgentTextWindow v-if="plain" format="plain" section="paragraph" :text="text" />
      <template v-else-if="prose">
        <p v-for="(runs, i) in prose" :key="i" dir="auto" class="paragraph-node whitespace-pre-wrap">
          <component :is="run.tag" v-for="(run, j) in runs" :key="j">{{ run.text }}</component>
        </p>
      </template>
      <MarkdownRender
        v-else
        :nodes="nodes"
        :custom-id="CUSTOM_ID"
        :final="final ?? true"
        :parse-options="agentMarkdownParseOptions"
        :smooth-streaming="false"
        :batch-rendering="false"
        :max-live-nodes="conversation && !paged && !expanded && nodes.length > markdownLiveNodes ? markdownLiveNodes : 0"
        :live-node-buffer="32"
        :typewriter="false"
        :fade="false"
      />
    </div>
    <AgentResourceViewer v-if="resource && files" :key="JSON.stringify(resource)" :api="files" :request="resource" @close="resource = undefined" />
    <p v-if="error" class="mt-2 text-xs text-ui-danger" role="alert">{{ error }}</p>
  </div>
</template>
