import { parseChecklistData } from '../../data/dataParsing'

const CYCLES = ['daily', 'weekly', 'monthly'] as const
const LEGACY_DEFAULTED_ITEM_KEYS = ['id', 'isHidden', 'tags'] as const
const LEGACY_DEFAULTED_SETTINGS_KEYS = [
  'serverRegion',
  'isAutoMoveEnabled',
  'shouldConfirmDelete',
] as const
const LEGACY_CHECKLIST_FIELDS = [
  'custom',
  'resetConfig',
  'lastCustomReset',
  'customResetMode',
] as const
const LEGACY_SETTINGS_FIELDS = ['autoMoveCompleted', 'confirmDelete', 'showCustomTab'] as const
const LEGACY_ITEM_FIELDS = ['completed', 'hidden', 'isPreset'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function hasAnyKey(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.some((key) => key in value)
}

function hasRetiredChecklistContent(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (hasAnyKey(value, LEGACY_CHECKLIST_FIELDS)) return true

  const settings = isRecord(value.settings) ? value.settings : null
  if (settings && hasAnyKey(settings, LEGACY_SETTINGS_FIELDS)) return true
  if (Array.isArray(value.daily) && Array.isArray(value.weekly) && value.monthly == null) {
    return true
  }

  for (const cycle of CYCLES) {
    const items = value[cycle]
    if (!Array.isArray(items)) return false
    for (const item of items) {
      if (!isRecord(item)) continue
      if (hasAnyKey(item, LEGACY_ITEM_FIELDS)) return true
      if (LEGACY_DEFAULTED_ITEM_KEYS.some((key) => !(key in item))) return true
      if (item.id === '' || item.isHidden === null || item.tags === null) return true
    }
  }

  return false
}

function hasRetiredChecklistData(value: unknown): boolean {
  if (hasRetiredChecklistContent(value)) return true
  if (!isRecord(value)) return false
  const settings = isRecord(value.settings) ? value.settings : null
  const uiPreferences = isRecord(value.uiPreferences) ? value.uiPreferences : null
  return (
    CYCLES.every((cycle) => Array.isArray(value[cycle])) &&
    (value.settings === undefined ||
      value.uiPreferences === undefined ||
      (settings !== null && LEGACY_DEFAULTED_SETTINGS_KEYS.some((key) => settings[key] == null)) ||
      (uiPreferences !== null && uiPreferences.cloudPatchHidden == null))
  )
}

function hasRetiredRevision(value: unknown): boolean {
  return isRecord(value) && typeof value.counter === 'number' && typeof value.writerId === 'string'
}

export function isRetiredChecklistValue(value: unknown): boolean {
  if (!isRecord(value)) return false
  if ('data' in value) {
    return (
      hasRetiredChecklistData(value.data) ||
      hasRetiredRevision(value.revision) ||
      (parseChecklistData(value.data) !== null && value.revision === undefined)
    )
  }
  return parseChecklistData(value) !== null || hasRetiredChecklistData(value)
}

export function isRetiredRestoreSession(value: unknown): boolean {
  if (!isRecord(value)) return false
  if (value.version === 1) return true
  return (
    value.version === 2 &&
    (hasRetiredChecklistContent(value.before) || hasRetiredChecklistContent(value.restored))
  )
}

export function isRetiredDisplayPreferences(value: unknown): boolean {
  return isRecord(value) && (value.theme === 'system' || value.language === 'system')
}

export function isRetiredTagColors(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.some(
      (entry) =>
        Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number',
    )
  )
}

export function isRetiredItemHeights(value: unknown): boolean {
  if (!isRecord(value)) return false
  return CYCLES.some((cycle) => {
    const heights = value[cycle]
    return (
      isRecord(heights) &&
      Object.values(heights).some(
        (height) => typeof height === 'number' && !Number.isInteger(height),
      )
    )
  })
}
