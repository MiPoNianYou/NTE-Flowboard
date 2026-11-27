import type { ChecklistContentSnapshot, ChecklistData } from './checklistData'
import { isChecklistContentSnapshot, isChecklistData } from './validation'

const CHECKLIST_KEYS = [
  'daily',
  'weekly',
  'monthly',
  'lastDailyReset',
  'lastWeeklyReset',
  'lastMonthlyReset',
  'settings',
  'uiPreferences',
] as const
const SNAPSHOT_KEYS = [
  'daily',
  'weekly',
  'monthly',
  'lastDailyReset',
  'lastWeeklyReset',
  'lastMonthlyReset',
] as const
const ITEM_KEYS = ['id', 'text', 'isCompleted', 'isHidden', 'order', 'tags'] as const
const SETTINGS_KEYS = ['serverRegion', 'isAutoMoveEnabled', 'shouldConfirmDelete'] as const
const UI_PREFERENCE_KEYS = ['cloudPatchHidden'] as const

function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  return Object.keys(record).length === keys.length && keys.every((key) => key in record)
}

function hasCurrentItemShape(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => hasExactKeys(item, ITEM_KEYS))
}

function hasCurrentContentShape(value: unknown): boolean {
  return (
    hasExactKeys(value, SNAPSHOT_KEYS) &&
    hasCurrentItemShape(value.daily) &&
    hasCurrentItemShape(value.weekly) &&
    hasCurrentItemShape(value.monthly)
  )
}

export function parseChecklistContentSnapshot(value: unknown): ChecklistContentSnapshot | null {
  return hasCurrentContentShape(value) && isChecklistContentSnapshot(value)
    ? structuredClone(value)
    : null
}

export function parseChecklistData(value: unknown): ChecklistData | null {
  if (!hasExactKeys(value, CHECKLIST_KEYS)) return null
  if (
    !hasCurrentItemShape(value.daily) ||
    !hasCurrentItemShape(value.weekly) ||
    !hasCurrentItemShape(value.monthly) ||
    !hasExactKeys(value.settings, SETTINGS_KEYS) ||
    !hasExactKeys(value.uiPreferences, UI_PREFERENCE_KEYS)
  ) {
    return null
  }
  return isChecklistData(value) ? structuredClone(value) : null
}
