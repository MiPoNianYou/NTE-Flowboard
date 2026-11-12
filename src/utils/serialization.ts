import type { ChecklistData } from '../types'
import { parseChecklistData } from './dataMigration'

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
    const result = parseChecklistData(parsed, new Date().toISOString())
    return result ? { data: result.data } : null
  } catch {
    return null
  }
}
