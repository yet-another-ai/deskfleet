<script setup lang="ts">
import { Bot, CalendarClock, SlidersHorizontal, SquarePen } from "@lucide/vue"
import { defineComponent } from "vue"
import { useRouter } from "vue-router"
import SidebarLink from "./SidebarLink.vue"

interface SidebarLinkState {
  label: string
  replace: boolean
  section: boolean
}

function initState(): SidebarLinkState {
  return {
    label: "New Session",
    replace: false,
    section: false,
  }
}

const RouterPreset = defineComponent({
  name: "RouterPreset",
  props: {
    routeName: {
      type: String,
      required: true,
    },
  },
  setup(props, { slots }) {
    const router = useRouter()
    void router.push({ name: props.routeName })
    return () => slots.default?.()
  },
})
</script>

<template>
  <Story title="Foundational/Layout & Chrome/SidebarLink">
    <Variant title="Default" :init-state="initState" auto-props-disabled>
      <template #default="{ state }">
        <RouterPreset route-name="new-session">
          <div class="w-60 p-2 bg-ui-sidebar border border-ui-border rounded-lg">
            <SidebarLink
              :to="{ name: 'new-session' }"
              :icon="SquarePen"
              :label="state.label"
              :replace="state.replace"
              :section="state.section"
            />
          </div>
        </RouterPreset>
      </template>
      <template #controls="{ state }">
        <HstText v-model="state.label" title="Label" />
        <HstCheckbox v-model="state.replace" title="Replace" />
        <HstCheckbox v-model="state.section" title="Section" />
      </template>
    </Variant>

    <Variant title="Settings Nav List" auto-props-disabled>
      <RouterPreset route-name="settings-preferences">
        <div class="w-60 p-2 flex flex-col gap-1 bg-ui-sidebar border border-ui-border rounded-lg">
          <SidebarLink :to="{ name: 'settings-preferences' }" :icon="SlidersHorizontal" label="Preferences" replace />
          <SidebarLink :to="{ name: 'settings-agents' }" :icon="Bot" label="Agents" replace />
          <SidebarLink :to="{ name: 'schedules' }" :icon="CalendarClock" label="Schedules" section />
        </div>
      </RouterPreset>
    </Variant>
  </Story>
</template>
