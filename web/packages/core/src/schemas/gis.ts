export type GisGoalStatus = "pending" | "active" | "done" | "cancelled"

export interface GisGoal {
  id: string
  title: string
  description?: string | null
  status: GisGoalStatus
  priority: 1 | 2 | 3
  created_at: string
  updated_at: string
}

export interface GisResource {
  id: string
  name: string
  type: string
  quantity: number
  unit?: string | null
  location?: string | null
  note?: string | null
  created_at: string
  updated_at: string
}

export interface GisState {
  goals: GisGoal[]
  resources: GisResource[]
  targets: GisTarget[]
}

export interface GisTarget {
  id: string
  name: string
  description?: string | null
  location?: string | null
  lat?: number | null
  lng?: number | null
  status: GisGoalStatus
  priority: 1 | 2 | 3
  created_at: string
  updated_at: string
}

export interface GisMapCommand {
  id: string
  action: string
  payload?: unknown
  toolCallId?: string | null
  createdAt: number
}

export interface RuntimeConfig {
  sentryDsn: string
  gisMapUrl: string
  bladeOsPath: string
}
