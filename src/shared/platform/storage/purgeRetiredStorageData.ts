import {
  CHECKLIST_STORAGE_KEY,
  ITEM_HEIGHTS_STORAGE_KEY,
  LOCAL_UI_PREFERENCES_STORAGE_KEY,
  RESTORE_BACKUP_STORAGE_KEY,
  TAG_COLORS_STORAGE_KEY,
} from './storageKeys'
import {
  isRetiredChecklistValue,
  isRetiredDisplayPreferences,
  isRetiredItemHeights,
  isRetiredRestoreSession,
  isRetiredTagColors,
} from './retiredStorageData'
import { removeStorageKey } from './storageKey'
import { reportStorageCleanupFailure } from './storageCleanupEvents'

const RETIRED_STORAGE_KEYS = [
  'nte-checklist-data',
  'flowboard-checklist-revision',
  'nte-corrupted-backup',
  'nte-auto-move-completed',
  'flowboard-setting-auto-move',
  'nte-confirm-delete',
  'flowboard-setting-confirm-delete',
  'flowboard-settings',
  'flowboard-ui-preferences',
  'flowboard-theme-preference',
  'flowboard-hidden-section-open',
  'nte-hidden-section-open',
  'nte-tab',
  'nte-item-heights',
  'tag-color-map',
  'nte-supabase-config',
  'flowboard-cloud-last-sync',
  'flowboard-cloud-last-seen',
  'nte-supabase-last-sync',
  'nte-supabase-last-seen',
  'flowboard-cloud-last-sync-corrupted-backup',
  'flowboard-cloud-last-seen-corrupted-backup',
  'flowboard-display-preferences-corrupted-backup',
  'flowboard-notification-enabled',
  `${RESTORE_BACKUP_STORAGE_KEY}-v1-backup`,
] as const

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    reportStorageCleanupFailure()
    return null
  }
}

export function purgeRetiredStorageData(storage: Storage | null = getStorage()): void {
  if (!storage) return
  let failed = false
  const removeIfPresent = (key: string) => {
    try {
      if (storage.getItem(key) !== null && !removeStorageKey(storage, key)) failed = true
    } catch {
      failed = true
    }
  }
  const removeIfRetired = (key: string, isRetired: (value: unknown) => boolean) => {
    try {
      const raw = storage.getItem(key)
      if (raw !== null && isRetired(parseJson(raw)) && !removeStorageKey(storage, key))
        failed = true
    } catch {
      failed = true
    }
  }

  for (const key of RETIRED_STORAGE_KEYS) removeIfPresent(key)
  removeIfRetired(CHECKLIST_STORAGE_KEY, isRetiredChecklistValue)
  removeIfRetired(RESTORE_BACKUP_STORAGE_KEY, isRetiredRestoreSession)
  removeIfRetired(LOCAL_UI_PREFERENCES_STORAGE_KEY, isRetiredDisplayPreferences)
  removeIfRetired(TAG_COLORS_STORAGE_KEY, isRetiredTagColors)
  removeIfRetired(ITEM_HEIGHTS_STORAGE_KEY, isRetiredItemHeights)

  if (failed) reportStorageCleanupFailure()
}
