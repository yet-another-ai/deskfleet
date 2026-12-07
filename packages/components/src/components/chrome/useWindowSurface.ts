import { computed } from "vue"
import { useI18n } from "vue-i18n"
import { useSessionLabel } from "../../composables/useSessionLabel.ts"
import { useFleetStore } from "../../stores/fleet.ts"

export interface WindowSurfaceProps {
  sessionId?: string
  workspaceAgent?: boolean
  workspaceId?: string
}

export function useWindowSurface(props: WindowSurfaceProps) {
  const { t } = useI18n()
  const fleet = useFleetStore()
  const sessionLabel = useSessionLabel()
  const sessionLocation = computed(() => props.sessionId ? fleet.findSession(props.sessionId) : null)
  const workspaceLocation = computed(() => props.workspaceAgent && props.workspaceId ? fleet.findWorkspace(props.workspaceId) : null)
  const githubRepositories = computed(() =>
    props.sessionId
      ? sessionLocation.value?.workspace?.githubRepositories
      : workspaceLocation.value?.workspace.githubRepositories,
  )
  const storageKey = computed(() =>
    props.sessionId
      ? props.sessionId
      : props.workspaceAgent
        ? `workspace-agent:${props.workspaceId ?? "__default__"}`
        : undefined,
  )
  const chatTitle = computed(() => {
    if (props.workspaceAgent) {
      return props.workspaceId
        ? (workspaceLocation.value?.workspace.name ?? t("superAgent.workspace"))
        : t("superAgent.defaultWorkspace")
    }
    return sessionLocation.value ? sessionLabel(sessionLocation.value.session) : t("panel.chat")
  })
  const chatTooltip = computed(() => {
    if (props.workspaceAgent) {
      const machineName = workspaceLocation.value?.machine.name ?? fleet.findMachine(fleet.targetId)?.name
      const label = props.workspaceId ? workspaceLocation.value?.workspace.name : t("superAgent.defaultWorkspace")
      return [machineName, label].filter(Boolean).join(" / ") || undefined
    }
    const location = sessionLocation.value ?? fleet.newSessionTarget
    return location ? [location.machine.name, location.workspace?.name].filter(Boolean).join(" / ") : undefined
  })
  return { sessionLocation, workspaceLocation, githubRepositories, storageKey, chatTitle, chatTooltip }
}
