export interface ChecklistItem {
  id: string
  text: string
  isCompleted: boolean
  isHidden: boolean
  order: number
  tags: string[]
}

export type ChecklistCycle = 'daily' | 'weekly' | 'monthly'

export type ServerRegion = 'asia' | 'america' | 'europe'

export interface ChecklistSettings {
  serverRegion: ServerRegion
  isAutoMoveEnabled: boolean
  shouldConfirmDelete: boolean
}

export interface ChecklistUiPreferences {
  cloudPatchHidden: boolean
}

export interface ChecklistData {
  daily: ChecklistItem[]
  weekly: ChecklistItem[]
  monthly: ChecklistItem[]
  lastDailyReset: string
  lastWeeklyReset: string
  lastMonthlyReset: string
  settings: ChecklistSettings
  uiPreferences: ChecklistUiPreferences
}

export type ChecklistContentSnapshot = Pick<
  ChecklistData,
  ChecklistCycle | 'lastDailyReset' | 'lastWeeklyReset' | 'lastMonthlyReset'
>
