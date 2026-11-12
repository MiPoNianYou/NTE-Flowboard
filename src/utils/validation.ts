import type { ChecklistContentSnapshot, ChecklistData, ChecklistItem } from '../types'

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isChecklistItemArray(value: unknown): value is ChecklistItem[] {
  return (
    Array.isArray(value) &&
    value.every((item): item is ChecklistItem => {
      if (!isObject(item)) return false
      return (
        typeof item.id === 'string' &&
        item.id.length > 0 &&
        typeof item.text === 'string' &&
        typeof item.isCompleted === 'boolean' &&
        typeof item.isHidden === 'boolean' &&
        typeof item.order === 'number' &&
        Number.isFinite(item.order) &&
        Array.isArray(item.tags) &&
        item.tags.every((tag: unknown) => typeof tag === 'string')
      )
    })
  )
}

export function isChecklistContentSnapshot(value: unknown): value is ChecklistContentSnapshot {
  if (!isObject(value)) return false
  return (
    isChecklistItemArray(value.daily) &&
    isChecklistItemArray(value.weekly) &&
    isChecklistItemArray(value.monthly) &&
    typeof value.lastDailyReset === 'string' &&
    typeof value.lastWeeklyReset === 'string' &&
    typeof value.lastMonthlyReset === 'string'
  )
}

export function isChecklistData(value: unknown): value is ChecklistData {
  if (!isObject(value) || !isChecklistContentSnapshot(value)) return false
  const data = value as Record<string, unknown>
  const settings = data.settings
  const ui = data.uiPreferences
  return (
    isObject(settings) &&
    ['asia', 'america', 'europe'].includes(settings.serverRegion as string) &&
    typeof settings.isAutoMoveEnabled === 'boolean' &&
    typeof settings.shouldConfirmDelete === 'boolean' &&
    isObject(ui) &&
    typeof ui.cloudPatchHidden === 'boolean'
  )
}
