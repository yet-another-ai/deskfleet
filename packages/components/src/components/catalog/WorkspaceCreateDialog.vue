<script setup lang="ts">
import { useMachineClient } from "../../composables/usePlatformClient.ts"

import { DialogTitle } from "reka-ui"
import { computed, onBeforeUnmount, ref, useTemplateRef, watch } from "vue"
import { useI18n } from "vue-i18n"
import type { CatalogDirectory } from "@deskfleet/client/catalog"
import { useFleetStore } from "../../stores/fleet.ts"
import { useCatalogEditsStore } from "../../stores/catalog-edits.ts"
import WorkspaceForm from "./WorkspaceForm.vue"
import UiDialog from "../common/UiDialog.vue"

const platformClient = useMachineClient()

const emit = defineEmits<{ created: [id: string]; cancel: [] }>()
const dialog = useTemplateRef<InstanceType<typeof UiDialog>>("dialog")
const { t } = useI18n()
const fleet = useFleetStore()
const browseDirectories = (path?: string) => platformClient.filesystem.listDirectories(path)
const edits = useCatalogEditsStore()
const attempt = computed(() => edits.creation.get(fleet.targetId))
const open = ref(true)
let created: string | undefined
let creating = false
function dismissed(): void {
  if (creating && !created) {
    creating = false
    fleet.dismissWorkspaceCreation()
  }
}
watch(open, value => { if (!value) dismissed() }, { flush: "sync" })
onBeforeUnmount(dismissed)

async function create(name: string, directories: CatalogDirectory[], trusted: boolean): Promise<void> {
  if (attempt.value?.pending) return
  creating = true
  try {
    await edits.submit(edits.creation, fleet.targetId, { name, directories, trusted }, async () => {
      const { id } = trusted
        ? await fleet.createWorkspace(name, directories, true)
        : await fleet.createWorkspace(name, directories)
      if (open.value && dialog.value && fleet.findWorkspace(id)) {
        created = id
        dialog.value.close()
      }
    })
  } finally { creating = false }
}

function closed(): void {
  if (created) emit("created", created)
  else emit("cancel")
}
</script>

<template>
  <UiDialog ref="dialog" v-slot="{ close }" v-model:open="open" class="w-[28rem]" @close="closed">
    <DialogTitle class="ui-dialog-title mb-5">{{ t("catalog.newWorkspace", { machine: fleet.localDesktopTarget.name }) }}</DialogTitle>
    <WorkspaceForm :initial="attempt?.draft" :pending="attempt?.pending" :failure="attempt?.error" :submit-label="t('catalog.create')" :disabled="!fleet.canManageCatalog || attempt?.pending" :browse="browseDirectories" :machine-name="fleet.localDesktopTarget.name" :save="create" @cancel="close" />
  </UiDialog>
</template>
