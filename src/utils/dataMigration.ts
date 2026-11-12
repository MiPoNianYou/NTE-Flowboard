import type { ChecklistData, ChecklistItem } from '../types'
import { DEFAULT_CHECKLIST_DATA } from './defaultData'
import { generateId } from './id'
import { isChecklistContentSnapshot, isChecklistData } from './validation'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseItems(value: unknown): ChecklistItem[] | null {
  if (!Array.isArray(value)) return null
  const items: ChecklistItem[] = []
  for (const raw of value) {
    if (!isRecord(raw)) return null
    const isCompleted = typeof raw.completed === 'boolean' ? raw.completed : raw.isCompleted
    const isHidden = typeof raw.hidden === 'boolean' ? raw.hidden : (raw.isHidden ?? false)
    const tags = raw.tags ?? []
    if (
      (raw.id !== undefined && typeof raw.id !== 'string') ||
      typeof raw.text !== 'string' ||
      typeof isCompleted !== 'boolean' ||
      typeof isHidden !== 'boolean' ||
      typeof raw.order !== 'number' ||
      !Number.isFinite(raw.order) ||
      !Array.isArray(tags) ||
      !tags.every((tag): tag is string => typeof tag === 'string')
    ) {
      return null
    }
    items.push({
      id: typeof raw.id === 'string' && raw.id.length > 0 ? raw.id : generateId(),
      text: raw.text,
      isCompleted,
      isHidden,
      order: raw.order,
      tags: [...tags],
    })
  }
  return items
    .sort((left, right) => left.order - right.order)
    .map((item, index) => ({ ...item, order: index + 1 }))
}

export function parseChecklistData(
  raw: unknown,
  fallbackResetAt?: string,
): { data: ChecklistData; migrated: boolean } | null {
  if (!isRecord(raw)) return null
  const daily = parseItems(raw.daily)
  const weekly = parseItems(raw.weekly)
  let monthlySource = raw.monthly
  if (Array.isArray(raw.custom) && raw.custom.length > 0) monthlySource = raw.custom
  else if ('custom' in raw && !Array.isArray(monthlySource)) {
    monthlySource = DEFAULT_CHECKLIST_DATA.monthly
  }
  const monthly = parseItems(monthlySource ?? [])
  if (!daily || !weekly || !monthly) return null

  if (raw.settings !== undefined && !isRecord(raw.settings)) return null
  if (raw.uiPreferences !== undefined && !isRecord(raw.uiPreferences)) return null
  const settings = raw.settings ?? {}
  const uiPreferences = raw.uiPreferences ?? {}
  const resetConfig = isRecord(raw.resetConfig) ? raw.resetConfig : {}
  const defaults = DEFAULT_CHECKLIST_DATA
  const resetTimestamp = (value: unknown, legacyValue?: unknown) =>
    typeof value === 'string'
      ? value
      : typeof legacyValue === 'string'
        ? legacyValue
        : fallbackResetAt
  const data = {
    daily,
    weekly,
    monthly,
    settings: {
      serverRegion:
        settings.serverRegion ?? resetConfig.serverRegion ?? defaults.settings.serverRegion,
      isAutoMoveEnabled:
        settings.isAutoMoveEnabled ??
        settings.autoMoveCompleted ??
        defaults.settings.isAutoMoveEnabled,
      shouldConfirmDelete:
        settings.shouldConfirmDelete ??
        settings.confirmDelete ??
        defaults.settings.shouldConfirmDelete,
    },
    uiPreferences: {
      cloudPatchHidden: uiPreferences.cloudPatchHidden ?? defaults.uiPreferences.cloudPatchHidden,
    },
    lastDailyReset: resetTimestamp(raw.lastDailyReset),
    lastWeeklyReset: resetTimestamp(raw.lastWeeklyReset),
    lastMonthlyReset: resetTimestamp(raw.lastMonthlyReset, raw.lastCustomReset),
  }
  if (!isChecklistData(data)) return null
  const migrated =
    !isChecklistContentSnapshot(raw) ||
    ['custom', 'resetConfig', 'lastCustomReset', 'customResetMode'].some((key) => key in raw) ||
    ['autoMoveCompleted', 'confirmDelete', 'showCustomTab'].some((key) => key in settings) ||
    [raw.daily, raw.weekly, raw.monthly].some(
      (items) =>
        Array.isArray(items) &&
        items.some(
          (item) =>
            isRecord(item) && ['completed', 'hidden', 'isPreset'].some((key) => key in item),
        ),
    )
  return { data, migrated }
}
