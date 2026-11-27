import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChecklistContentSnapshot } from '../../../../src/shared/data/checklistData'
import { RESTORE_BACKUP_STORAGE_KEY } from '../../../../src/shared/platform/storage/storageKeys'
import {
  captureChecklistContent,
  createChecklistRestoreSessionStore,
  createRestoreSession,
  hasChecklistContentChanged,
} from '../../../../src/features/checklist/persistence/checklistRestoreBackup'
import { createDefaultChecklistData } from '../../../../src/features/checklist/model/defaultData'
import type { ChecklistRevision } from '../../../../src/features/checklist/persistence/storage'
import { purgeRetiredStorageData } from '../../../../src/shared/platform/storage/purgeRetiredStorageData'
import { subscribeStorageCleanupEvents } from '../../../../src/shared/platform/storage/storageCleanupEvents'

const revision = '3:test' as ChecklistRevision

function createSession() {
  const data = createDefaultChecklistData('zh-CN')
  const restored: ChecklistContentSnapshot = {
    ...captureChecklistContent(data),
    daily: [],
  }
  return createRestoreSession(data, restored, new Date('2026-07-29T12:00:00.000Z'), revision)
}

describe('checklist restore session store', () => {
  beforeEach(() => localStorage.clear())

  it('conditionally creates and clears one durable session without storing settings', () => {
    const store = createChecklistRestoreSessionStore()
    const session = createSession()

    expect(store.save(session, null)).toBe(true)
    expect(store.load()).toEqual(session)
    expect(localStorage.getItem(RESTORE_BACKUP_STORAGE_KEY)).not.toContain('serverRegion')
    expect(store.clear(session.id)).toBe('success')
    expect(store.load()).toBeNull()
  })

  it('rejects writes and deletes made against a stale session id', () => {
    const store = createChecklistRestoreSessionStore()
    const session = createSession()
    expect(store.save(session, null)).toBe(true)

    expect(store.save({ ...session, id: 'replacement' }, 'stale')).toBe(false)
    expect(store.clear('stale')).toBe('conflict')
    expect(store.load()).toEqual(session)
  })

  it('defaults to no restore session after startup removes a version 1 backup', () => {
    const session = createSession()
    localStorage.setItem(
      RESTORE_BACKUP_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        createdAt: session.createdAt,
        before: session.before,
        restored: session.restored,
      }),
    )

    purgeRetiredStorageData()

    expect(localStorage.getItem(RESTORE_BACKUP_STORAGE_KEY)).toBeNull()
    expect(createChecklistRestoreSessionStore().load()).toBeNull()
    expect(localStorage.getItem(`${RESTORE_BACKUP_STORAGE_KEY}-v1-backup`)).toBeNull()
  })

  it.each([1, 2] as const)(
    'does not recover a version %i backup with retired item fields after startup cleanup',
    (version) => {
      const session = createSession()
      const legacy = {
        version,
        ...(version === 2 ? { id: 'existing-session', checklistRevision: revision } : {}),
        createdAt: session.createdAt,
        before: {
          ...session.before,
          daily: [{ text: 'Legacy item', isCompleted: true, isHidden: false, order: 8 }],
        },
        restored: {
          ...session.restored,
          daily: [
            {
              id: 'stable-default',
              text: 'Default item',
              isCompleted: false,
              isHidden: false,
              order: 4,
            },
          ],
        },
      }
      localStorage.setItem(RESTORE_BACKUP_STORAGE_KEY, JSON.stringify(legacy))

      purgeRetiredStorageData()

      expect(localStorage.getItem(RESTORE_BACKUP_STORAGE_KEY)).toBeNull()
      expect(createChecklistRestoreSessionStore().load()).toBeNull()
    },
  )

  it('detects checklist changes but ignores settings changes', () => {
    const data = createDefaultChecklistData('zh-CN')
    const expected = captureChecklistContent(data)

    expect(
      hasChecklistContentChanged(
        { ...data, settings: { ...data.settings, serverRegion: 'europe' } },
        expected,
      ),
    ).toBe(false)
    expect(hasChecklistContentChanged({ ...data, daily: [] }, expected)).toBe(true)
  })

  it('reports storage failures and ignores malformed sessions', () => {
    const failingStorage = {
      getItem: vi.fn(() => null),
      setItem: vi.fn(() => {
        throw new Error('quota exceeded')
      }),
      removeItem: vi.fn(() => {
        throw new Error('blocked')
      }),
    } as unknown as Storage
    const failingStore = createChecklistRestoreSessionStore(failingStorage)

    expect(failingStore.save(createSession(), null)).toBe(false)
    localStorage.setItem(RESTORE_BACKUP_STORAGE_KEY, JSON.stringify({ version: 2 }))
    expect(createChecklistRestoreSessionStore().load()).toBeNull()
  })

  it('loads a current session without rewriting it', () => {
    const session = createSession()
    const currentRaw = JSON.stringify(session)
    const failingStorage = {
      getItem: vi.fn((key: string) => (key === RESTORE_BACKUP_STORAGE_KEY ? currentRaw : null)),
      setItem: vi.fn(() => {
        throw new Error('quota exceeded')
      }),
      removeItem: vi.fn(),
    } as unknown as Storage

    const loaded = createChecklistRestoreSessionStore(failingStorage).load()

    expect(loaded).toEqual(session)
    expect(failingStorage.setItem).not.toHaveBeenCalled()
  })

  it.each(['getItem', 'getter'] as const)(
    'starts without a restore session when storage %s throws',
    (failure) => {
      const storageAccess =
        failure === 'getter'
          ? vi.spyOn(globalThis, 'localStorage', 'get')
          : vi.spyOn(Storage.prototype, 'getItem')
      storageAccess.mockImplementation(() => {
        throw new Error('storage blocked')
      })

      try {
        expect(createChecklistRestoreSessionStore().load()).toBeNull()
      } finally {
        storageAccess.mockRestore()
      }
    },
  )

  it('deletes malformed or unknown restore backups', () => {
    localStorage.setItem(RESTORE_BACKUP_STORAGE_KEY, JSON.stringify({ version: 99 }))

    expect(createChecklistRestoreSessionStore().load()).toBeNull()
    expect(localStorage.getItem(RESTORE_BACKUP_STORAGE_KEY)).toBeNull()
  })

  it('reports cleanup failure when an invalid restore backup cannot be deleted', () => {
    localStorage.setItem(RESTORE_BACKUP_STORAGE_KEY, JSON.stringify({ version: 99 }))
    const onCleanupFailure = vi.fn()
    const unsubscribe = subscribeStorageCleanupEvents(onCleanupFailure)
    const originalRemoveItem = Storage.prototype.removeItem
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key) {
      if (key === RESTORE_BACKUP_STORAGE_KEY) return
      originalRemoveItem.call(this, key)
    })

    expect(createChecklistRestoreSessionStore().load()).toBeNull()
    expect(localStorage.getItem(RESTORE_BACKUP_STORAGE_KEY)).not.toBeNull()
    expect(onCleanupFailure).toHaveBeenCalledOnce()
    unsubscribe()
  })
})
