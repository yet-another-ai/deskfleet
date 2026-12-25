<script setup lang="ts">
import { defineComponent, h, ref } from "vue"
import type { SessionTarget } from "../../stores/fleet.ts"
import SessionComposer from "../composer/SessionComposer.vue"
import WorkspaceReEditBanner from "./WorkspaceReEditBanner.vue"

const sampleLocation: SessionTarget = {
  machine: {
    id: "machine-1",
    name: "Studio Mac",
    local: true,
    online: true,
    desktop: true,
    terminals: [],
    sessions: [],
    workspaces: [{ id: "ws-1", name: "deskfleet-sa", directories: [{ path: "/workspace/deskfleet-sa" }], sessions: [], terminals: [] }],
  },
  workspace: { id: "ws-1", name: "deskfleet-sa", directories: [{ path: "/workspace/deskfleet-sa" }], sessions: [], terminals: [] },
}

const ReEditBannerDemo = defineComponent({
  name: "WorkspaceReEditBannerStoryDemo",
  props: {
    sourceMessageId: { type: String, default: "msg-stopped-1" },
    hasStashedDraft: { type: Boolean, default: false },
    disabled: { type: Boolean, default: false },
    touch: { type: Boolean, default: false },
  },
  setup(props) {
    const draft = ref("在 Super Agent 的设置项中，增加给 Super Agent 改名的功能。")
    return () => h(
      SessionComposer,
      {
        location: sampleLocation,
        modelValue: draft.value,
        "onUpdate:modelValue": (value: string) => { draft.value = value },
      },
      {
        "before-input": () => h(WorkspaceReEditBanner, {
          sourceMessageId: props.sourceMessageId,
          hasStashedDraft: props.hasStashedDraft,
          disabled: props.disabled,
          touch: props.touch,
        }),
      },
    )
  },
})
</script>

<template>
  <Story title="Domain/Agent Session/WorkspaceReEditBanner" auto-props-disabled>
    <Variant title="Default">
      <ReEditBannerDemo />
    </Variant>

    <Variant title="With Stashed Draft">
      <ReEditBannerDemo has-stashed-draft />
    </Variant>

    <Variant title="Narrow Width">
      <div class="mx-auto w-[340px] max-w-full border border-dashed border-ui-border/50 p-2">
        <ReEditBannerDemo has-stashed-draft />
      </div>
    </Variant>
  </Story>
</template>
