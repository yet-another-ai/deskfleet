export interface ShareSessionOption {
  id: string
  title: string
  updatedAt?: string
}

export interface ShareSessionGroup {
  machineId: string
  machineName: string
  online: boolean
  sessions: ShareSessionOption[]
}

/** Session IDs are machine-local integers, so selections always pair machineId and sessionId. */
export interface ShareSessionTarget {
  machineId: string
  sessionId: string
}
