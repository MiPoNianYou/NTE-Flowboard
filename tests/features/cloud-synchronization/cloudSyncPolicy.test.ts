import { describe, expect, it, vi } from 'vitest'
import { DEFAULT_CHECKLIST_DATA } from '../../../src/features/checklist/model/defaultData'
import {
  createCloudSyncPolicy,
  mergeIntents,
  shouldImportInitialRemoteData,
  shouldImportRemote,
} from '../../../src/features/cloud-synchronization/cloudSyncPolicy'

describe('mergeIntents', () => {
  it('combines pending intents without losing a forced pull', () => {
    expect(
      mergeIntents(
        { kind: 'pull', forcePull: true, skipFirstImport: true },
        { kind: 'push', forcePull: false, skipFirstImport: false },
      ),
    ).toEqual({ kind: 'sync', forcePull: true, skipFirstImport: true })
  })

  const skippableSync = {
    kind: 'sync' as const,
    forcePull: true,
    skipFirstImport: false,
    skipUnchangedPush: true,
  }
  const pull = { kind: 'pull' as const, forcePull: false, skipFirstImport: false }
  const push = { kind: 'push' as const, forcePull: false, skipFirstImport: false }

  it.each([pull, push])('preserves the unchanged-data check when $kind joins', (intent) => {
    expect(mergeIntents(skippableSync, intent)).toEqual(skippableSync)
    expect(mergeIntents(intent, skippableSync)).toEqual(skippableSync)
  })

  it('keeps combined push and pull neutral when a sync joins', () => {
    expect(mergeIntents(mergeIntents(push, pull), skippableSync)).toEqual(skippableSync)
    expect(mergeIntents(push, mergeIntents(pull, skippableSync))).toEqual(skippableSync)
  })

  it('preserves an explicit write requirement across coalesced intents', () => {
    const required = { ...skippableSync, skipFirstImport: true, skipUnchangedPush: false }
    const pending = mergeIntents(required, push)

    expect(mergeIntents(required, skippableSync)).toEqual(required)
    expect(mergeIntents(skippableSync, required)).toEqual(required)
    expect(mergeIntents(skippableSync, pending)).toEqual(required)
    expect(mergeIntents(pending, skippableSync)).toEqual(required)
  })
})

describe('remote import policy', () => {
  it('imports only newer remote data after a skipped initial import', () => {
    expect(shouldImportRemote('2026-01-02T00:00:00Z', '2026-01-01T00:00:00Z', true)).toBe(true)
    expect(shouldImportRemote('2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', true)).toBe(false)
    expect(shouldImportRemote('2026-01-02T00:00:00Z', null, true)).toBe(false)
  })

  it('allows first import only while local data matches defaults', () => {
    expect(shouldImportInitialRemoteData(DEFAULT_CHECKLIST_DATA)).toBe(true)
    expect(
      shouldImportInitialRemoteData({
        ...DEFAULT_CHECKLIST_DATA,
        settings: { ...DEFAULT_CHECKLIST_DATA.settings, shouldConfirmDelete: false },
      }),
    ).toBe(true)
    expect(
      shouldImportInitialRemoteData({
        ...DEFAULT_CHECKLIST_DATA,
        daily: [{ ...DEFAULT_CHECKLIST_DATA.daily[0], text: 'Changed locally' }],
      }),
    ).toBe(false)
  })
})

describe('createCloudSyncPolicy', () => {
  it('pulls and retries a push once after a conflict', async () => {
    const performPush = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'conflict',
        command: { ok: false, error: 'conflict' },
        stagedChangeId: null,
      })
      .mockResolvedValueOnce({ outcome: 'applied', command: { ok: true } })
    const performPull = vi.fn(async () => ({ succeeded: true, imported: false, merged: false }))
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => true,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => false,
      canSkipConflictRetry: () => false,
      acknowledgeConflict: vi.fn(async () => true),
      performPush,
      performPull,
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(performPush).toHaveBeenCalledTimes(2)
    expect(performPull).toHaveBeenCalledWith({ projectId: 'p', anonKey: 'k' }, 1, true, false)
  })

  it('skips a queued push when its local operations were already acknowledged', async () => {
    const performPush = vi.fn()
    const markSyncStarted = vi.fn()
    const onStalePushSkipped = vi.fn()
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted,
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => false,
      onStalePushSkipped,
      canSkipUnchangedPush: () => false,
      canSkipConflictRetry: () => false,
      acknowledgeConflict: vi.fn(async () => true),
      performPush,
      performPull: vi.fn(),
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(markSyncStarted).not.toHaveBeenCalled()
    expect(performPush).not.toHaveBeenCalled()
    expect(onStalePushSkipped).toHaveBeenCalledOnce()
  })

  it('keeps the initial sync write when there are no pending operations', async () => {
    const performPush = vi.fn(async () => ({
      outcome: 'applied' as const,
      command: { ok: true as const },
    }))
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => false,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => false,
      canSkipConflictRetry: () => false,
      acknowledgeConflict: vi.fn(async () => true),
      performPush,
      performPull: vi.fn(async () => ({ succeeded: true, imported: false, merged: false })),
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'sync', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(performPush).toHaveBeenCalledOnce()
  })

  it('settles a conflict after the remote snapshot already contains the staged operation', async () => {
    const performPush = vi.fn(async () => ({
      outcome: 'conflict' as const,
      command: { ok: false as const, error: 'conflict' },
      stagedChangeId: 'change-1',
    }))
    const acknowledgeConflict = vi.fn(async () => true)
    const performPull = vi.fn(async () => ({
      succeeded: true,
      imported: true,
      merged: false,
      remoteData: DEFAULT_CHECKLIST_DATA,
      remoteUpdatedAt: '2026-08-04T12:01:00.000Z',
      skippedOperations: 0,
    }))
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => true,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => true,
      canSkipConflictRetry: () => true,
      acknowledgeConflict,
      performPush,
      performPull,
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(performPush).toHaveBeenCalledOnce()
    expect(performPull).toHaveBeenCalledOnce()
    expect(acknowledgeConflict).toHaveBeenCalledWith(
      { projectId: 'p', anonKey: 'k' },
      1,
      'change-1',
      '2026-08-04T12:01:00.000Z',
      expect.any(Function),
    )
  })

  it('settles a conflict when a worker result already advanced the local cursor', async () => {
    const workerUpdatedAt = '2026-08-04T12:01:00.000Z'
    const conflictPullUpdatedAt = '2026-08-04T12:00:59.000Z'
    const performPush = vi.fn(async () => ({
      outcome: 'conflict' as const,
      command: { ok: false as const, error: 'conflict' },
      stagedChangeId: 'change-1',
    }))
    const acknowledgeConflict = vi.fn(async (_config, _version, _changeId, updatedAt) => {
      expect(updatedAt).not.toBe(workerUpdatedAt)
      return true
    })
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => true,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => false,
      canSkipConflictRetry: () => true,
      acknowledgeConflict,
      performPush,
      performPull: vi.fn(async () => ({
        succeeded: true,
        imported: false,
        merged: false,
        remoteData: DEFAULT_CHECKLIST_DATA,
        remoteUpdatedAt: conflictPullUpdatedAt,
        skippedOperations: 0,
      })),
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(performPush).toHaveBeenCalledOnce()
    expect(acknowledgeConflict).toHaveBeenCalledOnce()
    expect(acknowledgeConflict).toHaveBeenCalledWith(
      { projectId: 'p', anonKey: 'k' },
      1,
      'change-1',
      conflictPullUpdatedAt,
      expect.any(Function),
    )
  })

  it('does not settle a conflict when replay skipped a local operation', async () => {
    const performPush = vi.fn(async () => ({
      outcome: 'conflict' as const,
      command: { ok: false as const, error: 'conflict' },
      stagedChangeId: 'change-1',
    }))
    const acknowledgeConflict = vi.fn(async () => true)
    const onRepeatedConflict = vi.fn(() => ({ ok: false as const, error: 'repeated conflict' }))
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => true,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => true,
      canSkipConflictRetry: () => true,
      acknowledgeConflict,
      performPush,
      performPull: vi.fn(async () => ({
        succeeded: true,
        imported: true,
        merged: false,
        remoteData: DEFAULT_CHECKLIST_DATA,
        remoteUpdatedAt: '2026-08-04T12:01:00.000Z',
        skippedOperations: 1,
      })),
      onRepeatedConflict,
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: false, error: 'repeated conflict' })
    expect(performPush).toHaveBeenCalledOnce()
    expect(acknowledgeConflict).not.toHaveBeenCalled()
    expect(onRepeatedConflict).toHaveBeenCalledOnce()
  })

  it('retries if the local snapshot changes while the staged change is acknowledged', async () => {
    const performPush = vi
      .fn()
      .mockResolvedValueOnce({
        outcome: 'conflict' as const,
        command: { ok: false as const, error: 'conflict' },
        stagedChangeId: 'change-1',
      })
      .mockResolvedValueOnce({ outcome: 'applied' as const, command: { ok: true as const } })
    const canSkipConflictRetry = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
    const policy = createCloudSyncPolicy({
      getConfig: () => ({ config: { projectId: 'p', anonKey: 'k' }, version: 1 }),
      getSessionVersion: () => 1,
      getSyncError: () => null,
      getFailureMessage: () => 'failed',
      markSyncStarted: vi.fn(),
      onMissingConfiguration: vi.fn(),
      hasPendingLocalOperations: () => true,
      onStalePushSkipped: vi.fn(),
      canSkipUnchangedPush: () => false,
      canSkipConflictRetry,
      acknowledgeConflict: vi.fn(async () => true),
      performPush,
      performPull: vi.fn(async () => ({
        succeeded: true,
        imported: true,
        merged: false,
        remoteData: DEFAULT_CHECKLIST_DATA,
        remoteUpdatedAt: '2026-08-04T12:01:00.000Z',
        skippedOperations: 0,
      })),
      onRepeatedConflict: () => ({ ok: false, error: 'repeated conflict' }),
    })

    await expect(
      policy.execute({ kind: 'push', forcePull: false, skipFirstImport: false }),
    ).resolves.toEqual({ ok: true })
    expect(canSkipConflictRetry).toHaveBeenCalledTimes(3)
    expect(performPush).toHaveBeenCalledTimes(2)
  })
})
