import { computed, onBeforeUnmount, ref, watch, type ComputedRef, type Ref } from "vue"
import { useI18n } from "vue-i18n"
import type { DeskfleetDesktopApi } from "@deskfleet/client/desktop-api"
import type { FollowUpRunRecord, SuperSnapshot, SuperWorkspaceId } from "@deskfleet/protocol/super-agent"
import { enableTakeoverOnMachine } from "../services/workspace-agent-follow-up.ts"
import { evidenceAvailabilityKey, formatRunTime as formatRunTimeWithLocale } from "../services/workspace-agent-helpers.ts"

export interface WorkspaceFollowUpRunsOptions {
  api: () => NonNullable<DeskfleetDesktopApi["superAgent"]>
  workspaceId: () => SuperWorkspaceId
  snapshot: Ref<SuperSnapshot | undefined>
  attachmentScope: ComputedRef<string>
  ticketMenuOpen: Ref<boolean>
  machineName: ComputedRef<string>
  scopeInfo: () => {
    serverUrl?: string
    userId?: string
    teamId?: string
    machineId: string
    platform: string
  }
  refresh: () => Promise<void>
}

export function useWorkspaceFollowUpRuns(options: WorkspaceFollowUpRunsOptions) {
  const { t, locale } = useI18n()

  const followUpBusy = ref(false)
  const followUpError = ref("")
  const fetchedFollowUpRuns = ref<FollowUpRunRecord[]>([])
  const extraFollowUpRuns = ref<FollowUpRunRecord[]>([])
  const followUpRunsCursor = ref<{ createdAt: string; id: string }>()
  const followUpRunsLoading = ref(false)
  const followUpRunsLoadedOnce = ref(false)

  let followUpRunsToken = 0
  let followUpConsentToken = 0
  let disposed = false

  const pendingAuthScheduleCount = computed(() => options.snapshot.value?.followUp?.pendingAuthScheduleCount ?? 0)
  const takeoverActive = computed(() =>
    !!options.snapshot.value?.followUp?.authorized && options.snapshot.value?.followUp?.takeoverAllSessions === true,
  )
  const needsFollowUpConsent = computed(() =>
    !!options.snapshot.value?.supportsProactiveFollowUp
    && !!options.api().followUpAuth
    && !takeoverActive.value
    && (!!options.snapshot.value.followUp?.needsConsent || pendingAuthScheduleCount.value > 0),
  )

  const followUpRuns = computed<FollowUpRunRecord[]>(() => {
    const primary = options.snapshot.value?.followUpRuns ?? fetchedFollowUpRuns.value
    const merged = new Map<string, FollowUpRunRecord>()
    for (const run of primary) merged.set(run.id, run)
    for (const run of extraFollowUpRuns.value) {
      if (!merged.has(run.id)) merged.set(run.id, run)
    }
    return [...merged.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
  })

  async function loadFollowUpRuns(append = false) {
    const api = options.api()
    const listRuns = api.followUpRuns
    if (!options.snapshot.value?.supportsProactiveFollowUp || !listRuns || followUpRunsLoading.value) return
    const scope = options.attachmentScope.value
    const workspaceId = options.workspaceId()
    const token = ++followUpRunsToken
    const isCurrent = () => !disposed && options.attachmentScope.value === scope && options.api() === api && options.workspaceId() === workspaceId && followUpRunsToken === token
    followUpRunsLoading.value = true
    followUpError.value = ""
    try {
      if (!append) {
        const page = await listRuns({ workspaceId: workspaceId ?? undefined, limit: 20 })
        if (!isCurrent()) return
        fetchedFollowUpRuns.value = page.runs
        extraFollowUpRuns.value = []
        followUpRunsCursor.value = page.nextCursor
        followUpRunsLoadedOnce.value = true
      } else if (followUpRunsCursor.value) {
        const page = await listRuns({ workspaceId: workspaceId ?? undefined, cursor: followUpRunsCursor.value, limit: 20 })
        if (!isCurrent()) return
        extraFollowUpRuns.value = [...extraFollowUpRuns.value, ...page.runs]
        followUpRunsCursor.value = page.nextCursor
      }
    } catch (reason) {
      if (!isCurrent()) return
      followUpError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      if (isCurrent()) followUpRunsLoading.value = false
    }
  }

  async function consentBackgroundFollowUp() {
    const api = options.api()
    if (followUpBusy.value || !api.followUpAuth) return
    const scope = options.attachmentScope.value
    const token = ++followUpConsentToken
    const isCurrent = () => !disposed && options.attachmentScope.value === scope && options.api() === api && followUpConsentToken === token
    followUpBusy.value = true
    followUpError.value = ""
    try {
      const info = options.scopeInfo()
      const receipt = await enableTakeoverOnMachine(api, {
        serverUrl: info.serverUrl,
        userId: info.userId,
        teamId: info.teamId,
        machineId: info.machineId,
      }, { platform: info.platform, deviceLabel: info.platform, machineName: options.machineName.value })
      if (!isCurrent()) return
      if (receipt.status === "stale_ignored" || !receipt.authorized || receipt.summary?.takeoverAllSessions !== true) {
        followUpError.value = t("superAgent.followUp.takeoverAllAuthFailed")
      }
      await options.refresh()
    } catch (reason) {
      if (!isCurrent()) return
      followUpError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      if (isCurrent()) followUpBusy.value = false
    }
  }

  function patchLocalRunArchive(runId: string, archive: boolean) {
    const snapRun = options.snapshot.value?.followUpRuns?.find(item => item.id === runId)
    const update = (list: FollowUpRunRecord[]) => list.map(item => {
      if (item.id !== runId) return item
      if (snapRun) return snapRun
      const now = new Date().toISOString()
      if (archive) return { ...item, archiveState: "archived" as const, archivedAt: item.archivedAt ?? now, updatedAt: now }
      const { archiveState: _archiveState, archivedAt: _archivedAt, ...rest } = item
      return { ...rest, updatedAt: now }
    })
    if (extraFollowUpRuns.value.some(item => item.id === runId)) {
      extraFollowUpRuns.value = update(extraFollowUpRuns.value)
    }
    if (fetchedFollowUpRuns.value.some(item => item.id === runId)) {
      fetchedFollowUpRuns.value = update(fetchedFollowUpRuns.value)
    }
  }

  const runStatusLabel = (status?: FollowUpRunRecord["status"]) => (status ? t(`superAgent.followUp.runStatus.${status}`) : "")
  const evidenceAvailabilityLabel = (availability: FollowUpRunRecord["evidenceAvailability"]) => t(evidenceAvailabilityKey(availability))
  const formatRunTime = (iso?: string) => formatRunTimeWithLocale(iso, locale.value)
  const canChangeRunArchive = () => !!options.snapshot.value?.supportsFollowUpRunArchive && !!options.api().archiveFollowUpRun
  const runBaseTitle = (run: FollowUpRunRecord) => run.scheduleTitle ?? run.sourceId
  const runSourceLabel = (run: FollowUpRunRecord) =>
    t(run.sourceKind === "schedule" ? "superAgent.followUp.fromSchedule" : "superAgent.followUp.fromSession", { title: runBaseTitle(run) })
  const evidenceLabelFor = (run: FollowUpRunRecord) =>
    run.evidenceAvailability === "available" ? undefined : evidenceAvailabilityLabel(run.evidenceAvailability)

  watch(() => options.snapshot.value, snap => {
    if (!snap) return
    if (snap.followUpRuns !== undefined) {
      if (!extraFollowUpRuns.value.length) followUpRunsCursor.value = snap.followUpRunsCursor
      return
    }
    if (snap.supportsProactiveFollowUp && options.api().followUpRuns && !followUpRunsLoadedOnce.value) {
      void loadFollowUpRuns(false)
    }
  }, { immediate: true })

  watch(options.ticketMenuOpen, open => {
    if (open && options.snapshot.value?.supportsProactiveFollowUp && options.snapshot.value?.followUpRuns === undefined && options.api().followUpRuns) {
      void loadFollowUpRuns(false)
    }
  })

  watch(options.attachmentScope, () => {
    followUpRunsToken++
    followUpConsentToken++
    followUpRunsLoading.value = false
    followUpBusy.value = false
    fetchedFollowUpRuns.value = []
    extraFollowUpRuns.value = []
    followUpRunsCursor.value = undefined
    followUpRunsLoadedOnce.value = false
    followUpError.value = ""
  }, { flush: "sync" })

  onBeforeUnmount(() => {
    disposed = true
    followUpRunsToken++
    followUpConsentToken++
  })

  return {
    followUpBusy,
    followUpError,
    followUpRuns,
    followUpRunsCursor,
    followUpRunsLoading,
    pendingAuthScheduleCount,
    needsFollowUpConsent,
    loadFollowUpRuns,
    consentBackgroundFollowUp,
    patchLocalRunArchive,
    runStatusLabel,
    evidenceAvailabilityLabel,
    formatRunTime,
    canChangeRunArchive,
    runBaseTitle,
    runSourceLabel,
    evidenceLabelFor,
  }
}
