<script setup lang="ts">
import type { FileResourceRequest, FilesApi } from "@deskfleet/client/files"
import { defineComponent, Fragment, h, onMounted, onUnmounted, ref, type PropType } from "vue"
import { createStoryDesktopApi } from "../../../histoire/fixtures.ts"
import { useAppearanceStore } from "../../stores/appearance.ts"
import UiButton from "../common/UiButton.vue"
import AgentResourceViewer from "./AgentResourceViewer.vue"

const source = `/**
 * Select the working directory on the session's machine.
 * A missing directory leaves the workspace unchanged.
 */
type Workspace = { name: string; directories: string[] }

export function defaultDirectory(workspace: Workspace): string {
  const [directory] = workspace.directories
  if (!directory) {
    throw new Error("Choose a workspace directory first")
  }

  return directory
}

const workspace = { name: "deskfleet", directories: ["/work/deskfleet"] }
console.log(defaultDirectory(workspace))
`

const plainTextContent = "Remote workspace notes\n\nKeep <placeholder> values unchanged.\n  Indentation and blank lines remain visible.\n"

function fileApi(name: string, content: string): FilesApi {
  const data = new TextEncoder().encode(content)
  return {
    ...createStoryDesktopApi().files!,
    resolveResource: async () => ({ name, path: `/work/deskfleet/${name}`, kind: "file", size: data.byteLength, modifiedAt: 1_761_739_200_000 }),
    readResource: async () => ({ name, data, mimeType: "text/plain" }),
  }
}

const codeRequest: FileResourceRequest = {
  target: { kind: "machine", teamId: "team-1", machineId: "machine-1" },
  sessionId: "session-1",
  uri: "workspace.ts#L7-L11",
}

const plainTextRequest: FileResourceRequest = {
  target: { kind: "machine", teamId: "team-1", machineId: "machine-1" },
  sessionId: "session-1",
  uri: "notes.txt",
}

const ResourceViewerDemo = defineComponent({
  name: "AgentResourceViewerStoryDemo",
  props: {
    fileName: { type: String, required: true },
    content: { type: String, required: true },
    request: { type: Object as PropType<FileResourceRequest>, required: true },
    dark: { type: Boolean, default: false },
  },
  setup(props) {
    const open = ref(true)
    const api = fileApi(props.fileName, props.content)
    const appearance = useAppearanceStore()

    let prevTheme: string | undefined
    let prevColorScheme = ""
    let prevDarkClass = false
    let prevSetting = appearance.settings.theme

    onMounted(() => {
      if (!props.dark || typeof document === "undefined") return
      prevTheme = document.documentElement.dataset.theme
      prevColorScheme = document.documentElement.style.colorScheme
      prevDarkClass = document.documentElement.classList.contains("dark")
      prevSetting = appearance.settings.theme
      document.documentElement.dataset.theme = "dark"
      document.documentElement.style.colorScheme = "dark"
      document.documentElement.classList.add("dark")
      appearance.settings.theme = "dark"
    })

    onUnmounted(() => {
      if (!props.dark || typeof document === "undefined") return
      if (prevTheme === undefined) delete document.documentElement.dataset.theme
      else document.documentElement.dataset.theme = prevTheme
      document.documentElement.style.colorScheme = prevColorScheme
      document.documentElement.classList.toggle("dark", prevDarkClass)
      appearance.settings.theme = prevSetting
    })

    return () => h(Fragment, [
      h(UiButton, { onClick: () => { open.value = true } }, () => "Preview file"),
      open.value
        ? h(AgentResourceViewer, {
            api,
            request: props.request,
            onClose: () => { open.value = false },
          })
        : null,
    ])
  },
})
</script>

<template>
  <Story title="Domain/Markdown & Diagrams/AgentResourceViewer" auto-props-disabled>
    <Variant title="Code With Line Range">
      <ResourceViewerDemo file-name="workspace.ts" :content="source" :request="codeRequest" />
    </Variant>

    <Variant title="Dark Code With Line Range">
      <ResourceViewerDemo file-name="workspace.ts" :content="source" :request="codeRequest" dark />
    </Variant>

    <Variant title="Plain Text">
      <ResourceViewerDemo file-name="notes.txt" :content="plainTextContent" :request="plainTextRequest" />
    </Variant>
  </Story>
</template>
