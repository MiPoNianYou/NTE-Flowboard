import type { ChecklistData } from './checklistData'
import { parseChecklistData } from './dataParsing'

export interface ImportResult {
  data: ChecklistData
}

export function toOrderedData(data: ChecklistData): Record<string, unknown> {
  return {
    daily: data.daily,
    weekly: data.weekly,
    monthly: data.monthly,
    settings: data.settings,
    uiPreferences: data.uiPreferences,
    lastDailyReset: data.lastDailyReset,
    lastWeeklyReset: data.lastWeeklyReset,
    lastMonthlyReset: data.lastMonthlyReset,
  }
}

export function exportData(data: ChecklistData): string {
  return JSON.stringify(toOrderedData(data), null, 2)
}

export function importData(json: string): ImportResult | null {
  try {
    const parsed: unknown = JSON.parse(json)
    const data = parseChecklistData(parsed)
    return data ? { data } : null
  } catch {
    return null
  }
}
