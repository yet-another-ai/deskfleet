import { useLocalStorage } from "@vueuse/core"
import { computed, hasInjectionContext, toValue, type MaybeRefOrGetter } from "vue"
import { useLayoutStore } from "../stores/layout.ts"
import { useMachineRuntimes } from "./useMachineRuntimes.ts"

export const SIDEBAR_COLLAPSED_FOLDERS_STORAGE_KEY = "deskfleet.sidebar-collapsed-folders"

export function createSidebarFolders(scope: MaybeRefOrGetter<string> = "local") {
  const saved = useLocalStorage<Record<string, Record<string, string[]>>>(
    SIDEBAR_COLLAPSED_FOLDERS_STORAGE_KEY, {}, { writeDefaults: false, flush: "post" },
  )
  const machines = computed(() => saved.value[toValue(scope)] ?? {})
  const isOpen = (machineId: string, key: string) => !(machines.value[machineId]?.includes(key) ?? false)

  function setOpen(machineId: string, key: string, open: boolean): void {
    const current = machines.value[machineId] ?? []
    if (open !== current.includes(key)) return
    const next = open ? current.filter(item => item !== key) : [...current, key]
    const nextMachines = { ...machines.value }
    if (next.length) nextMachines[machineId] = next
    else delete nextMachines[machineId]
    const nextSaved = { ...saved.value }
    if (Object.keys(nextMachines).length) nextSaved[toValue(scope)] = nextMachines
    else delete nextSaved[toValue(scope)]
    saved.value = nextSaved
  }

  return { isOpen, setOpen }
}

export type SidebarFolders = ReturnType<typeof createSidebarFolders>

export const useSidebarFolders = () => (hasInjectionContext() ? useMachineRuntimes()?.sidebarFolders : undefined) ?? useLayoutStore().sidebarFolders
