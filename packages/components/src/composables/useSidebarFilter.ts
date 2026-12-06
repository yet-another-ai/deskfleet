import { computed, ref, shallowReactive } from "vue"
import { useMachineRuntimes } from "./useMachineRuntimes.ts"
import { useLayoutStore } from "../stores/layout.ts"

export type SidebarSessionFilter = "all" | "unread" | "working"

export interface SidebarMachineCounts {
  unread: number
  working: number
  unknown?: boolean
}

export function createSidebarFilter() {
  const filter = ref<SidebarSessionFilter>("all")
  const counts = shallowReactive(new Map<string, SidebarMachineCounts>())
  const sum = (key: "unread" | "working") => {
    let total = 0
    for (const item of counts.values()) total += item[key]
    return total
  }
  const hasUnknown = computed(() => {
    for (const item of counts.values()) if (item.unknown === true) return true
    return false
  })
  return { filter, counts, hasUnknown, totalUnread: computed(() => sum("unread")), totalWorking: computed(() => sum("working")) }
}

export type SidebarFilterState = ReturnType<typeof createSidebarFilter>

/** Shared across the host sidebar and every mounted remote machine surface. */
export const useSidebarFilter = () => useMachineRuntimes()?.sidebarFilter ?? useLayoutStore().sidebarFilter
