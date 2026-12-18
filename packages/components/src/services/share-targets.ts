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
