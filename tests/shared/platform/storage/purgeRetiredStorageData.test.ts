import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  captureChecklistContent,
  createRestoreSession,
} from '../../../../src/features/checklist/persistence/checklistRestoreBackup'
import { createDefaultChecklistData } from '../../../../src/features/checklist/model/defaultData'
import { purgeRetiredStorageData } from '../../../../src/shared/platform/storage/purgeRetiredStorageData'
import {
  createChecklistStorageAdapter,
  type ChecklistRevision,
} from '../../../../src/features/checklist/persistence/storage'
import { subscribeStorageCleanupEvents } from '../../../../src/shared/platform/storage/storageCleanupEvents'
import {
  CHECKLIST_STORAGE_KEY,
  ITEM_HEIGHTS_STORAGE_KEY,
  LOCAL_UI_PREFERENCES_STORAGE_KEY,
  RESTORE_BACKUP_STORAGE_KEY,
  TAG_COLORS_STORAGE_KEY,
} from '../../../../src/shared/platform/storage/storageKeys'

const retiredKeys = [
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
]

function currentChecklist() {
  return createDefaultChecklistData('zh-CN')
}

function currentRestoreSession() {
  const data = currentChecklist()
  return createRestoreSession(
    data,
    captureChecklistContent(data),
    new Date('2026-08-01T00:00:00.000Z'),
    '3:writer' as ChecklistRevision,
  )
}

describe('purgeRetiredStorageData', () => {
  let onFailure: ReturnType<typeof vi.fn<() => void>>
  let unsubscribe: () => void

  beforeEach(() => {
    localStorage.clear()
    onFailure = vi.fn()
    unsubscribe = subscribeStorageCleanupEvents(onFailure)
    onFailure.mockClear()
  })

  afterEach(() => {
    unsubscribe()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('deletes retired keys without copying values or touching current and unrelated keys', () => {
    for (const key of retiredKeys) localStorage.setItem(key, `retired:${key}`)
    const currentValues = {
      [CHECKLIST_STORAGE_KEY]: JSON.stringify({ data: currentChecklist(), revision: '3:writer' }),
      [RESTORE_BACKUP_STORAGE_KEY]: JSON.stringify(currentRestoreSession()),
      [LOCAL_UI_PREFERENCES_STORAGE_KEY]: JSON.stringify({
        theme: 'dark',
        language: 'en-US',
        timeFormat: '12h',
        hiddenSectionOpen: false,
      }),
      [TAG_COLORS_STORAGE_KEY]: JSON.stringify([['existing', { kind: 'palette', index: 2 }]]),
      [ITEM_HEIGHTS_STORAGE_KEY]: JSON.stringify({ daily: { item: 42 }, weekly: {}, monthly: {} }),
      'flowboard-cloud-config': JSON.stringify({ projectId: 'current', anonKey: 'public-key' }),
      'flowboard-cloud-sync-state': JSON.stringify({ projectId: 'current' }),
      'flowboard-corrupted-backup': 'existing recovery copy',
      unrelated: 'keep',
    }
    for (const [key, raw] of Object.entries(currentValues)) localStorage.setItem(key, raw)
    const setItem = vi.spyOn(Storage.prototype, 'setItem')

    purgeRetiredStorageData()

    for (const key of retiredKeys) expect(localStorage.getItem(key), key).toBeNull()
    for (const [key, raw] of Object.entries(currentValues)) {
      expect(localStorage.getItem(key), key).toBe(raw)
    }
    expect(setItem).not.toHaveBeenCalled()
    expect(onFailure).not.toHaveBeenCalled()
  })

  it.each([
    ['a bare checklist', () => currentChecklist()],
    ['an envelope without revision', () => ({ data: currentChecklist() })],
    [
      'an object revision',
      () => ({ data: currentChecklist(), revision: { counter: 1, writerId: 'retired' } }),
    ],
    [
      'a custom cycle',
      () => ({ data: { ...currentChecklist(), custom: [] }, revision: '1:retired' }),
    ],
    [
      'a retired setting',
      () => {
        const data = currentChecklist()
        return {
          data: { ...data, settings: { ...data.settings, autoMoveCompleted: true } },
          revision: '1:retired',
        }
      },
    ],
    [
      'retired item fields',
      () => ({
        data: {
          ...currentChecklist(),
          daily: [{ id: 'old', text: 'Old task', completed: true, hidden: false, order: 0 }],
        },
        revision: '1:retired',
      }),
    ],
    [
      'an item missing tags',
      () => ({
        data: {
          ...currentChecklist(),
          daily: [{ id: 'old', text: 'Old task', isCompleted: true, isHidden: false, order: 0 }],
        },
        revision: '1:retired',
      }),
    ],
    [
      'a checklist without settings',
      () => {
        const { settings: _settings, ...data } = currentChecklist()
        return { data, revision: '1:retired' }
      },
    ],
    [
      'a checklist without UI preferences',
      () => {
        const { uiPreferences: _ui, ...data } = currentChecklist()
        return { data, revision: '1:retired' }
      },
    ],
  ] as const)('removes %s under the current checklist key', (_name, createValue) => {
    localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(createValue()))

    purgeRetiredStorageData()

    expect(localStorage.getItem(CHECKLIST_STORAGE_KEY)).toBeNull()
    expect(localStorage.length).toBe(0)
    expect(onFailure).not.toHaveBeenCalled()
  })

  it.each([
    [
      'a missing monthly cycle',
      () => {
        const { monthly: _monthly, ...data } = currentChecklist()
        return data
      },
    ],
    ['a null monthly cycle', () => ({ ...currentChecklist(), monthly: null })],
    ['empty settings', () => ({ ...currentChecklist(), settings: {} })],
    ['empty UI preferences', () => ({ ...currentChecklist(), uiPreferences: {} })],
    [
      'an empty item id',
      () => ({
        ...currentChecklist(),
        daily: [{ ...currentChecklist().daily[0], id: '' }],
      }),
    ],
    [
      'a null hidden flag',
      () => ({
        ...currentChecklist(),
        daily: [{ ...currentChecklist().daily[0], isHidden: null }],
      }),
    ],
    [
      'null tags',
      () => ({
        ...currentChecklist(),
        daily: [{ ...currentChecklist().daily[0], tags: null }],
      }),
    ],
  ] as const)(
    'deletes a known old structure with %s without creating a backup',
    (_name, createData) => {
      localStorage.setItem(
        CHECKLIST_STORAGE_KEY,
        JSON.stringify({ data: createData(), revision: '3:old' }),
      )

      purgeRetiredStorageData()

      expect(localStorage.length).toBe(0)
    },
  )

  it.each(['serverRegion', 'isAutoMoveEnabled', 'shouldConfirmDelete'] as const)(
    'deletes settings missing the previously defaulted %s field',
    (missingField) => {
      const data = currentChecklist()
      const { [missingField]: _missing, ...settings } = data.settings
      localStorage.setItem(
        CHECKLIST_STORAGE_KEY,
        JSON.stringify({ data: { ...data, settings }, revision: '3:old' }),
      )

      purgeRetiredStorageData()

      expect(localStorage.length).toBe(0)
    },
  )

  it.each([
    [RESTORE_BACKUP_STORAGE_KEY, { ...currentRestoreSession(), version: 1 }],
    [
      RESTORE_BACKUP_STORAGE_KEY,
      {
        ...currentRestoreSession(),
        restored: {
          ...currentRestoreSession().restored,
          daily: [{ text: 'Old task', completed: false }],
        },
      },
    ],
    [LOCAL_UI_PREFERENCES_STORAGE_KEY, { theme: 'system', language: 'en-US' }],
    [LOCAL_UI_PREFERENCES_STORAGE_KEY, { theme: 'dark', language: 'system' }],
    [TAG_COLORS_STORAGE_KEY, [['old tag', 2]]],
    [ITEM_HEIGHTS_STORAGE_KEY, { daily: { old: 41.5 }, weekly: {}, monthly: {} }],
  ])('removes a recognized retired structure from %s', (key, value) => {
    localStorage.setItem(key, JSON.stringify(value))

    purgeRetiredStorageData()

    expect(localStorage.getItem(key)).toBeNull()
    expect(localStorage.length).toBe(0)
  })

  it('leaves unknown corruption for each owner to recover', () => {
    const unknownValues = {
      [CHECKLIST_STORAGE_KEY]: '{broken json',
      [RESTORE_BACKUP_STORAGE_KEY]: JSON.stringify({ version: 99 }),
      [LOCAL_UI_PREFERENCES_STORAGE_KEY]: JSON.stringify({ theme: 'unknown' }),
      [TAG_COLORS_STORAGE_KEY]: JSON.stringify({ unknown: true }),
      [ITEM_HEIGHTS_STORAGE_KEY]: JSON.stringify({ daily: { broken: 'height' } }),
    }
    for (const [key, raw] of Object.entries(unknownValues)) localStorage.setItem(key, raw)

    purgeRetiredStorageData()

    for (const [key, raw] of Object.entries(unknownValues)) {
      expect(localStorage.getItem(key), key).toBe(raw)
    }
    const result = createChecklistStorageAdapter().load()
    expect(result.status).toBe('recovered')
    expect(result.error).toBe('invalid-checklist')
    expect(localStorage.getItem('flowboard-corrupted-backup')).toBe('{broken json')
  })

  it.each(['text', 'order', 'isCompleted'] as const)(
    'preserves a current checklist missing required %s for the original recovery path',
    (missingField) => {
      const data = currentChecklist()
      const { [missingField]: _missing, ...damagedItem } = data.daily[0]
      const raw = JSON.stringify({
        data: { ...data, daily: [damagedItem] },
        revision: '3:current',
      })
      localStorage.setItem(CHECKLIST_STORAGE_KEY, raw)

      purgeRetiredStorageData()

      expect(localStorage.getItem(CHECKLIST_STORAGE_KEY)).toBe(raw)
      const result = createChecklistStorageAdapter().load()
      expect(result.status).toBe('recovered')
      expect(result.error).toBe('invalid-checklist')
      expect(localStorage.getItem('flowboard-corrupted-backup')).toBe(raw)
    },
  )

  it.each([
    ['settings', null],
    ['uiPreferences', null],
    ['daily', undefined],
    ['weekly', undefined],
    ['lastDailyReset', undefined],
  ] as const)('preserves an invalid %s value that the old format also rejected', (key, value) => {
    const raw = JSON.stringify({
      data: { ...currentChecklist(), [key]: value },
      revision: '3:current',
    })
    localStorage.setItem(CHECKLIST_STORAGE_KEY, raw)

    purgeRetiredStorageData()

    expect(localStorage.getItem(CHECKLIST_STORAGE_KEY)).toBe(raw)
    expect(createChecklistStorageAdapter().load().status).toBe('recovered')
    expect(localStorage.getItem('flowboard-corrupted-backup')).toBe(raw)
  })

  it('uses defaults after deleting the only old checklist, without creating a backup', () => {
    localStorage.setItem(CHECKLIST_STORAGE_KEY, JSON.stringify(currentChecklist()))

    purgeRetiredStorageData()
    const result = createChecklistStorageAdapter().load()

    expect(result.status).toBe('defaulted')
    expect(result.snapshot.revision).toBe('0:')
    expect(localStorage.length).toBe(0)
  })

  it.each(['throw', 'silent'] as const)(
    'reports %s deletion failures, continues cleanup, and retries on the next run',
    (failureMode) => {
      localStorage.setItem('nte-checklist-data', 'old checklist')
      localStorage.setItem('nte-tab', 'weekly')
      const originalRemove = Storage.prototype.removeItem
      const removeItem = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (
        this: Storage,
        key: string,
      ) {
        if (key === 'nte-checklist-data') {
          if (failureMode === 'throw') throw new Error('storage blocked')
          return
        }
        originalRemove.call(this, key)
      })

      expect(() => purgeRetiredStorageData()).not.toThrow()

      expect(onFailure).toHaveBeenCalledOnce()
      expect(localStorage.getItem('nte-checklist-data')).toBe('old checklist')
      expect(localStorage.getItem('nte-tab')).toBeNull()
      removeItem.mockRestore()

      purgeRetiredStorageData()

      expect(localStorage.getItem('nte-checklist-data')).toBeNull()
      expect(onFailure).toHaveBeenCalledOnce()
    },
  )

  it('reports failed reads while still removing other old keys', () => {
    localStorage.setItem('nte-tab', 'weekly')
    const originalGet = Storage.prototype.getItem
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      if (key === 'nte-checklist-data') throw new Error('storage read blocked')
      return originalGet.call(this, key)
    })

    expect(() => purgeRetiredStorageData()).not.toThrow()

    expect(localStorage.getItem('nte-tab')).toBeNull()
    expect(onFailure).toHaveBeenCalledOnce()
  })

  it('allows absent storage without interrupting startup', () => {
    vi.stubGlobal('localStorage', undefined)

    expect(() => purgeRetiredStorageData()).not.toThrow()
    expect(() => purgeRetiredStorageData(null)).not.toThrow()
    expect(onFailure).not.toHaveBeenCalled()
  })

  it('reports a blocked storage getter without interrupting startup', () => {
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get: () => {
        throw new Error('storage access blocked')
      },
    })
    try {
      expect(() => purgeRetiredStorageData()).not.toThrow()
      expect(onFailure).toHaveBeenCalledOnce()
    } finally {
      Object.defineProperty(globalThis, 'localStorage', descriptor)
    }
  })
})
