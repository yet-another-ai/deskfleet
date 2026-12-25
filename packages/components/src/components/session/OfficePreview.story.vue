<script setup lang="ts">
import { computed, defineComponent, h, type PropType } from "vue"
import type { OfficePreviewKind, PreviewMode } from "../../services/preview.ts"
import docxUrl from "../../test/fixtures/office/preview.docx?url"
import pptxUrl from "../../test/fixtures/office/preview.pptx?url"
import xlsxUrl from "../../test/fixtures/office/preview.xlsx?url"
import PreviewViewer from "./PreviewViewer.vue"

const word = {
  kind: "docx" as const,
  content: docxUrl,
  title: "preview.docx",
  mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}

const excel = {
  kind: "xlsx" as const,
  content: xlsxUrl,
  title: "preview.xlsx",
  mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

const powerpoint = {
  kind: "pptx" as const,
  content: pptxUrl,
  title: "preview.pptx",
  mimeType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
}

const corruptData = new Uint8Array([0x50, 0x4b, 0x03, 0x04])
const corruptContent = `data:${word.mimeType};base64,UEsDBA==`

const OfficePreviewFrame = defineComponent({
  name: "OfficePreviewStoryFrame",
  props: {
    kind: { type: String as PropType<OfficePreviewKind>, required: true },
    content: { type: String, default: undefined },
    data: { type: Object as PropType<Uint8Array>, default: undefined },
    title: { type: String, required: true },
    mimeType: { type: String, required: true },
    mode: { type: String as PropType<PreviewMode>, default: "tab" },
  },
  setup(props) {
    // Vite asset paths are browser URLs, not paths on the session's machine.
    const resolvedContent = computed(() => {
      if (!props.content) return undefined
      if (typeof window === "undefined") return props.content
      return new URL(props.content, window.location.href).href
    })
    const frameStyle = computed(() => ({
      width: "100%",
      maxWidth: props.mode === "focus" ? "none" : props.mode === "inline" ? "640px" : "800px",
      height: props.mode === "focus" ? "calc(100vh - 32px)" : props.mode === "inline" ? "420px" : "620px",
      minHeight: "360px",
    }))

    return () => h("div", { class: "flex min-h-0 flex-col", style: frameStyle.value }, [
      h(PreviewViewer, {
        kind: props.kind,
        content: resolvedContent.value,
        data: props.data,
        title: props.title,
        mimeType: props.mimeType,
        mode: props.mode,
        class: "h-full min-h-0",
      }),
    ])
  },
})
</script>

<template>
  <Story title="Domain/Markdown & Diagrams/OfficePreview" :meta="{ layout: 'fullscreen' }" auto-props-disabled>
    <Variant title="Word Tab">
      <OfficePreviewFrame :kind="word.kind" :content="word.content" :title="word.title" :mime-type="word.mimeType" mode="tab" />
    </Variant>

    <Variant title="Excel Tab">
      <OfficePreviewFrame :kind="excel.kind" :content="excel.content" :title="excel.title" :mime-type="excel.mimeType" mode="tab" />
    </Variant>

    <Variant title="PowerPoint Tab">
      <OfficePreviewFrame :kind="powerpoint.kind" :content="powerpoint.content" :title="powerpoint.title" :mime-type="powerpoint.mimeType" mode="tab" />
    </Variant>

    <Variant title="Word Inline">
      <OfficePreviewFrame :kind="word.kind" :content="word.content" :title="word.title" :mime-type="word.mimeType" mode="inline" />
    </Variant>

    <Variant title="Excel Inline">
      <OfficePreviewFrame :kind="excel.kind" :content="excel.content" :title="excel.title" :mime-type="excel.mimeType" mode="inline" />
    </Variant>

    <Variant title="PowerPoint Inline">
      <OfficePreviewFrame :kind="powerpoint.kind" :content="powerpoint.content" :title="powerpoint.title" :mime-type="powerpoint.mimeType" mode="inline" />
    </Variant>

    <Variant title="Word Fullscreen">
      <OfficePreviewFrame :kind="word.kind" :content="word.content" :title="word.title" :mime-type="word.mimeType" mode="focus" />
    </Variant>

    <Variant title="Excel Fullscreen">
      <OfficePreviewFrame :kind="excel.kind" :content="excel.content" :title="excel.title" :mime-type="excel.mimeType" mode="focus" />
    </Variant>

    <Variant title="PowerPoint Fullscreen">
      <OfficePreviewFrame :kind="powerpoint.kind" :content="powerpoint.content" :title="powerpoint.title" :mime-type="powerpoint.mimeType" mode="focus" />
    </Variant>

    <Variant title="Corrupt Document">
      <OfficePreviewFrame
        :kind="word.kind"
        :content="corruptContent"
        :data="corruptData"
        title="corrupt.docx"
        :mime-type="word.mimeType"
        mode="tab"
      />
    </Variant>
  </Story>
</template>
