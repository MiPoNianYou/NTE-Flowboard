import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChecklistData } from '../../../../src/shared/data/checklistData'
import {
  createChecklistStorageAdapter,
  EMPTY_CHECKLIST_REVISION,
} from '../../../../src/features/checklist/persistence/storage'

function makeChecklistData(overrides: Partial<ChecklistData> = {}): ChecklistData {
  return {
    daily: [
      { id: 'st1', text: 'Task 1', isCompleted: false, isHidden: false, order: 1, tags: [] },
      { id: 'st2', text: 'Task 2', isCompleted: true, isHidden: false, order: 2, tags: [] },
    ],
    weekly: [
      { id: 'sw1', text: 'Weekly 1', isCompleted: false, isHidden: false, order: 1, tags: [] },
    ],
    monthly: [],
    settings: { serverRegion: 'asia', isAutoMoveEnabled: true, shouldConfirmDelete: true },
    uiPreferences: { cloudPatchHidden: false },
    lastDailyReset: '2026-08-04T00:00:00.000Z',
    lastWeeklyReset: '2026-08-04T00:00:00.000Z',
    lastMonthlyReset: '2026-08-04T00:00:00.000Z',
    ...overrides,
  }
}

function createStorage() {
  let values = new Map<string, string>()
  return {
    getItem: vi.fn((key: string) => values.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => values.set(key, value)),
    removeItem: vi.fn((key: string) => values.delete(key)),
    clear: vi.fn(() => {
      values = new Map()
    }),
  } as unknown as Storage
}

function createAdapter(storage: Storage, writerId = 'writer') {
  return createChecklistStorageAdapter({
    storage,
    createDefaultData: () => makeChecklistData(),
    createWriterId: () => writerId,
  })
}

describe('createChecklistStorageAdapter', () => {
  let storage: Storage

  beforeEach(() => {
    storage = createStorage()
  })

  afterEach(() => vi.restoreAllMocks())

  it('returns an explicit synchronous default result for empty storage', () => {
    const result = createAdapter(storage).load()

    expect(result).toEqual({
      status: 'defaulted',
      snapshot: { data: makeChecklistData(), revision: EMPTY_CHECKLIST_REVISION },
      error: null,
    })
  })

  it('loads a valid enveloped checklist without rewriting it', () => {
    const input = makeChecklistData({ daily: [] })
    storage.setItem('flowboard-checklist', JSON.stringify({ data: input, revision: '4:other' }))
    vi.mocked(storage.setItem).mockClear()

    const result = createAdapter(storage).load()

    expect(result.status).toBe('loaded')
    expect(result.snapshot.data).toEqual(input)
    expect(result.snapshot.revision).toBe('4:other')
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('ignores a retired snapshot with omitted settings without backing it up', () => {
    const data = makeChecklistData()
    const { settings: _settings, uiPreferences: _ui, ...olderData } = data
    const stored = JSON.stringify({ data: olderData, revision: '3:old-writer' })
    storage.setItem('flowboard-checklist', stored)

    const result = createAdapter(storage).load()

    expect(result.status).toBe('defaulted')
    expect(result.snapshot.data).toEqual(makeChecklistData())
    expect(result.snapshot.revision).toBe(EMPTY_CHECKLIST_REVISION)
    expect(storage.getItem('flowboard-checklist')).toBe(stored)
    expect(storage.getItem('flowboard-corrupted-backup')).toBeNull()
  })

  it('ignores a residual legacy revision beside a valid envelope', () => {
    const input = makeChecklistData({ daily: [] })
    storage.setItem('flowboard-checklist', JSON.stringify({ data: input, revision: '4:current' }))
    storage.setItem('flowboard-checklist-revision', JSON.stringify({ counter: 2, writerId: 'old' }))

    expect(createAdapter(storage).load().status).toBe('loaded')
    expect(storage.getItem('flowboard-checklist-revision')).toBe(
      JSON.stringify({ counter: 2, writerId: 'old' }),
    )
  })

  it('backs up invalid data and reports recovery without emitting UI effects', () => {
    storage.setItem('flowboard-checklist', '{invalid json')

    const result = createAdapter(storage).load()

    expect(result.status).toBe('recovered')
    expect(result.error).toBe('invalid-checklist')
    expect(storage.getItem('flowboard-corrupted-backup')).toBe('{invalid json')
    expect(result.snapshot.data).toEqual(makeChecklistData())
  })

  it('backs up a checklist with invalid settings instead of accepting it', () => {
    const invalid = JSON.stringify({
      data: {
        ...makeChecklistData(),
        settings: { serverRegion: 'mars', isAutoMoveEnabled: true, shouldConfirmDelete: true },
      },
      revision: '2:invalid',
    })
    storage.setItem('flowboard-checklist', invalid)

    const result = createAdapter(storage).load()

    expect(result.status).toBe('recovered')
    expect(result.error).toBe('invalid-checklist')
    expect(storage.getItem('flowboard-corrupted-backup')).toBe(invalid)
  })

  it('uses defaults when only legacy checklist and standalone settings keys exist', () => {
    storage.setItem(
      'nte-checklist-data',
      JSON.stringify({
        daily: [{ text: 'Legacy daily', completed: true, order: 4 }],
        weekly: [],
        custom: [],
        settings: { serverRegion: 'america' },
        lastDailyReset: '2026-07-01T00:00:00.000Z',
        lastWeeklyReset: '2026-07-01T00:00:00.000Z',
        lastCustomReset: '2026-07-01T00:00:00.000Z',
      }),
    )
    storage.setItem('nte-auto-move-completed', 'false')
    storage.setItem('nte-confirm-delete', 'false')
    vi.mocked(storage.setItem).mockClear()

    const result = createAdapter(storage).load()

    expect(result.status).toBe('defaulted')
    expect(result.error).toBeNull()
    expect(result.snapshot.data).toEqual(makeChecklistData())
    expect(storage.getItem).not.toHaveBeenCalledWith('nte-checklist-data')
    expect(storage.getItem).not.toHaveBeenCalledWith('nte-auto-move-completed')
    expect(storage.getItem).not.toHaveBeenCalledWith('nte-confirm-delete')
    expect(storage.setItem).not.toHaveBeenCalled()
    expect(storage.removeItem).not.toHaveBeenCalled()
  })

  it('does not read or rewrite conflicting standalone legacy settings', () => {
    storage.setItem('nte-auto-move-completed', 'true')
    storage.setItem('flowboard-setting-auto-move', 'false')

    const result = createAdapter(storage).load()

    expect(result.status).toBe('defaulted')
    expect(result.error).toBeNull()
    expect(result.snapshot.data.settings).toEqual(makeChecklistData().settings)
    expect(storage.getItem('nte-auto-move-completed')).toBe('true')
    expect(storage.getItem('flowboard-setting-auto-move')).toBe('false')
  })

  it('loads the current checklist without reading a conflicting legacy checklist', () => {
    const current = makeChecklistData()
    const legacy = makeChecklistData({ daily: [] })
    storage.setItem('flowboard-checklist', JSON.stringify({ data: current, revision: '4:current' }))
    storage.setItem('nte-checklist-data', JSON.stringify(legacy))

    const result = createAdapter(storage).load()

    expect(result.status).toBe('loaded')
    expect(result.error).toBeNull()
    expect(result.snapshot.data).toEqual(current)
    expect(storage.getItem).not.toHaveBeenCalledWith('nte-checklist-data')
    expect(storage.getItem('nte-checklist-data')).toBe(JSON.stringify(legacy))
  })

  it('recovers damaged current data without reading a valid legacy checklist', () => {
    const legacy = makeChecklistData({ weekly: [] })
    storage.setItem('flowboard-checklist', '{broken')
    storage.setItem('nte-checklist-data', JSON.stringify(legacy))

    const result = createAdapter(storage).load()

    expect(result.status).toBe('recovered')
    expect(result.error).toBe('invalid-checklist')
    expect(result.snapshot.data).toEqual(makeChecklistData())
    expect(storage.getItem('flowboard-corrupted-backup')).toBe('{broken')
    expect(storage.getItem('nte-checklist-data')).toBe(JSON.stringify(legacy))
  })

  it('ignores invalid legacy checklist data while loading a valid current checklist', () => {
    const current = makeChecklistData()
    storage.setItem('flowboard-checklist', JSON.stringify({ data: current, revision: '4:current' }))
    storage.setItem('nte-checklist-data', '{broken')

    const result = createAdapter(storage).load()

    expect(result.status).toBe('loaded')
    expect(result.error).toBeNull()
    expect(storage.getItem('nte-checklist-data')).toBe('{broken')
    expect(storage.removeItem).not.toHaveBeenCalled()
  })

  it('defaults legacy fields stored under the current checklist key without rewriting them', () => {
    storage.setItem(
      'flowboard-checklist',
      JSON.stringify({
        daily: [{ text: 'Legacy', completed: true, hidden: false, order: 1 }],
        weekly: [],
        custom: [],
        settings: { autoMoveCompleted: false, confirmDelete: false },
        lastDailyReset: '2026-07-01T00:00:00.000Z',
        lastWeeklyReset: '2026-07-01T00:00:00.000Z',
        lastCustomReset: '2026-07-01T00:00:00.000Z',
      }),
    )

    const stored = storage.getItem('flowboard-checklist')
    vi.mocked(storage.setItem).mockClear()

    const result = createAdapter(storage).load()

    expect(result.status).toBe('defaulted')
    expect(result.snapshot.data).toEqual(makeChecklistData())
    expect(storage.getItem('flowboard-checklist')).toBe(stored)
    expect(storage.getItem('flowboard-corrupted-backup')).toBeNull()
    expect(storage.setItem).not.toHaveBeenCalled()
  })

  it('defaults an unversioned checklist without creating an envelope or backup', () => {
    const input = makeChecklistData()
    storage.setItem('flowboard-checklist', JSON.stringify(input))

    const result = createAdapter(storage).load()

    expect(result.status).toBe('defaulted')
    expect(result.snapshot.data).toEqual(makeChecklistData())
    expect(result.snapshot.revision).toBe(EMPTY_CHECKLIST_REVISION)
    expect(storage.getItem('flowboard-checklist')).toBe(JSON.stringify(input))
    expect(storage.getItem('flowboard-corrupted-backup')).toBeNull()
  })

  it('round-trips snapshots and advances opaque revisions across adapter instances', () => {
    const first = createAdapter(storage, 'first')
    const second = createAdapter(storage, 'second')
    const firstSaved = first.save(makeChecklistData(), EMPTY_CHECKLIST_REVISION)
    const secondSaved = second.save(makeChecklistData({ daily: [] }), EMPTY_CHECKLIST_REVISION)

    expect(first.isNewer(secondSaved.revision, firstSaved.revision)).toBe(true)
    expect(first.load().snapshot).toEqual(secondSaved)
    expect(typeof secondSaved.revision).toBe('string')
  })

  it('rejects a save when storage does not retain the written snapshot', () => {
    const silentStorage = createStorage()
    vi.mocked(silentStorage.setItem).mockImplementation(() => undefined)

    expect(() =>
      createAdapter(silentStorage).save(makeChecklistData(), EMPTY_CHECKLIST_REVISION),
    ).toThrow('Checklist revision was superseded during save')
  })

  it('rejects a save when a newer conflicting snapshot wins before readback', () => {
    const values = new Map<string, string>()
    const concurrentStorage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (key !== 'flowboard-checklist') {
          values.set(key, value)
          return
        }
        values.set(
          key,
          JSON.stringify({
            data: makeChecklistData({ daily: [] }),
            revision: '2:other',
          }),
        )
      },
      removeItem: (key: string) => values.delete(key),
      clear: () => values.clear(),
    } as unknown as Storage
    const adapter = createAdapter(concurrentStorage, 'writer')

    expect(() => adapter.save(makeChecklistData(), EMPTY_CHECKLIST_REVISION)).toThrow(
      'Checklist revision was superseded during save',
    )
    expect(adapter.load().snapshot).toEqual({
      data: makeChecklistData({ daily: [] }),
      revision: '2:other',
    })
  })

  it('publishes complete external snapshots until unsubscribed', () => {
    const adapter = createAdapter(storage)
    const listener = vi.fn()
    const unsubscribe = adapter.subscribe(listener)
    const externalSnapshot = {
      data: makeChecklistData({ daily: [] }),
      revision: '7:other-tab',
    }
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'flowboard-checklist',
        newValue: JSON.stringify(externalSnapshot),
      }),
    )

    expect(listener).toHaveBeenCalledWith(externalSnapshot)
    unsubscribe()
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'flowboard-checklist',
        newValue: JSON.stringify(externalSnapshot),
      }),
    )
    expect(listener).toHaveBeenCalledOnce()
  })

  it('reports unavailable storage through the load result', () => {
    const result = createChecklistStorageAdapter({
      storage: null,
      createDefaultData: () => makeChecklistData(),
    }).load()

    expect(result.status).toBe('recovered')
    expect(result.error).toBe('storage-read-failed')
  })

  it.each(['getItem', 'getter'] as const)(
    'keeps checklist initialization available when storage %s throws',
    (failure) => {
      const storageAccess =
        failure === 'getter'
          ? vi.spyOn(globalThis, 'localStorage', 'get')
          : vi.spyOn(Storage.prototype, 'getItem')
      storageAccess.mockImplementation(() => {
        throw new Error('storage blocked')
      })

      try {
        const result = createChecklistStorageAdapter({
          createDefaultData: () => makeChecklistData(),
        }).load()

        expect(result).toEqual({
          status: 'recovered',
          snapshot: { data: makeChecklistData(), revision: EMPTY_CHECKLIST_REVISION },
          error: 'storage-read-failed',
        })
      } finally {
        storageAccess.mockRestore()
      }
    },
  )
})
