import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useCloudSync } from '../../../../src/features/cloud-synchronization/hooks/useCloudSync'
import type { ChecklistData } from '../../../../src/shared/data/checklistData'
import type {
  CloudSynchronization,
  CloudSynchronizationOptions,
  CloudSynchronizationSnapshot,
} from '../../../../src/features/cloud-synchronization/cloudSynchronization'
import type { ChecklistSynchronizationPort } from '../../../../src/features/checklist/checklistContracts'
import { DEFAULT_CHECKLIST_DATA } from '../../../../src/features/checklist/model/defaultData'

const mockedModule = vi.hoisted(() => {
  let snapshot: CloudSynchronizationSnapshot = {
    isConfigured: false,
    syncStatus: 'disconnected',
    lastSyncTime: null,
    syncError: null,
    hasPendingLocalChanges: false,
    backgroundSyncStatus: 'inactive',
    requiresDatabaseUpgrade: false,
    recoveryStatus: 'none',
    recoveryRemoteUpdatedAt: null,
  }
  const listeners = new Set<() => void>()
  const synchronization: CloudSynchronization = {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: vi.fn(),
    stop: vi.fn(),
    updateLocalData: vi.fn(),
    configure: vi.fn(async () => ({ ok: true as const })),
    syncNow: vi.fn(async () => ({ ok: true as const })),
    disconnect: vi.fn(async () => ({ ok: true as const })),
    clearError: vi.fn(),
    recoverPending: vi.fn(async () => ({ ok: true as const })),
  }
  return {
    synchronization,
    setSnapshot: (next: CloudSynchronizationSnapshot) => {
      snapshot = next
      listeners.forEach((listener) => listener())
    },
    reset: () => {
      snapshot = {
        isConfigured: false,
        syncStatus: 'disconnected',
        lastSyncTime: null,
        syncError: null,
        hasPendingLocalChanges: false,
        backgroundSyncStatus: 'inactive',
        requiresDatabaseUpgrade: false,
        recoveryStatus: 'none',
        recoveryRemoteUpdatedAt: null,
      }
      listeners.clear()
    },
  }
})

vi.mock(
  '../../../../src/features/cloud-synchronization/cloudSynchronization',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../src/features/cloud-synchronization/cloudSynchronization')
      >()
    return {
      ...actual,
      createCloudSynchronization: vi.fn(() => mockedModule.synchronization),
    }
  },
)

import { createCloudSynchronization } from '../../../../src/features/cloud-synchronization/cloudSynchronization'

describe('useCloudSync', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockedModule.reset()
  })

  it('binds the module snapshot and lifecycle to React', () => {
    const syncPort = createPort()
    const { result, unmount } = renderHook(() =>
      useCloudSync({ data: DEFAULT_CHECKLIST_DATA, syncPort }),
    )

    expect(result.current).toMatchObject({
      isConfigured: false,
      syncStatus: 'disconnected',
      hasPendingLocalChanges: false,
    })
    expect(result.current.onRetryQueuedOrder).toBeUndefined()
    expect(mockedModule.synchronization.start).toHaveBeenCalledOnce()
    expect(mockedModule.synchronization.updateLocalData).toHaveBeenCalledWith(
      DEFAULT_CHECKLIST_DATA,
      null,
    )

    unmount()
    expect(mockedModule.synchronization.stop).toHaveBeenCalledOnce()
  })

  it('updates React when the module publishes a new snapshot', () => {
    const syncPort = createPort()
    const { result } = renderHook(() => useCloudSync({ data: DEFAULT_CHECKLIST_DATA, syncPort }))

    act(() => {
      mockedModule.setSnapshot({
        isConfigured: true,
        syncStatus: 'connected',
        lastSyncTime: '2026-08-04T12:00:00.000Z',
        syncError: null,
        hasPendingLocalChanges: true,
        backgroundSyncStatus: 'pending',
        requiresDatabaseUpgrade: true,
        retryQueuedOrder: vi.fn<() => Promise<void>>(),
        recoveryStatus: 'none',
        recoveryRemoteUpdatedAt: null,
      })
    })

    expect(result.current).toMatchObject({
      isConfigured: true,
      syncStatus: 'connected',
      lastSyncTime: '2026-08-04T12:00:00.000Z',
      hasPendingLocalChanges: true,
      requiresDatabaseUpgrade: true,
    })
    expect(result.current.onRetryQueuedOrder).toBe(
      mockedModule.synchronization.getSnapshot().retryQueuedOrder,
    )
  })

  it('forwards commands to the deep module', async () => {
    const retryQueuedOrder = vi.fn<() => Promise<void>>().mockResolvedValue(undefined)
    const syncPort = createPort()
    const { result } = renderHook(() => useCloudSync({ data: DEFAULT_CHECKLIST_DATA, syncPort }))

    act(() => {
      mockedModule.setSnapshot({
        ...mockedModule.synchronization.getSnapshot(),
        retryQueuedOrder,
      })
    })
    await expect(result.current.onSetupSupabase('project', 'key')).resolves.toEqual({ ok: true })
    await expect(result.current.onTriggerSync()).resolves.toEqual({ ok: true })
    await result.current.onRetryQueuedOrder?.()
    result.current.onClearSyncError()
    result.current.onTeardownSupabase()

    expect(mockedModule.synchronization.configure).toHaveBeenCalledWith('project', 'key')
    expect(mockedModule.synchronization.syncNow).toHaveBeenCalledOnce()
    expect(retryQueuedOrder).toHaveBeenCalledOnce()
    expect(mockedModule.synchronization.clearError).toHaveBeenCalledOnce()
    expect(mockedModule.synchronization.disconnect).toHaveBeenCalledOnce()
  })

  it('binds the required Checklist port without rebuilding the module', () => {
    const syncPort = createPort()
    const nextData = structuredClone(DEFAULT_CHECKLIST_DATA)
    nextData.daily[0].text = 'Changed checklist data'
    const { rerender } = renderHook(({ data }) => useCloudSync({ data, syncPort }), {
      initialProps: {
        data: DEFAULT_CHECKLIST_DATA as ChecklistData,
      },
    })
    const options = vi.mocked(createCloudSynchronization).mock
      .calls[0][0] as CloudSynchronizationOptions
    vi.mocked(mockedModule.synchronization.updateLocalData).mockClear()

    rerender({
      data: nextData,
    })

    expect(options.syncPort).toBe(syncPort)
    expect(mockedModule.synchronization.updateLocalData).toHaveBeenCalledExactlyOnceWith(
      nextData,
      null,
    )
    expect(createCloudSynchronization).toHaveBeenCalledOnce()
  })

  it('forwards the presence of pending Checklist operations', () => {
    const syncPort = createPort()
    const { rerender } = renderHook(({ data }) => useCloudSync({ data, syncPort }), {
      initialProps: { data: DEFAULT_CHECKLIST_DATA as ChecklistData },
    })
    const changedData = structuredClone(DEFAULT_CHECKLIST_DATA)
    changedData.daily[0].text = 'Local operation'
    vi.mocked(syncPort.captureSnapshot).mockReturnValue({
      data: changedData,
      operationVersion: 4,
      operations: [
        {
          version: 1,
          transition: {
            kind: 'edit-item',
            cycle: 'daily',
            id: changedData.daily[0].id,
            text: changedData.daily[0].text,
            tags: changedData.daily[0].tags,
          },
        },
        {
          version: 4,
          transition: {
            kind: 'edit-item',
            cycle: 'daily',
            id: changedData.daily[0].id,
            text: changedData.daily[0].text,
            tags: changedData.daily[0].tags,
          },
        },
      ],
    })

    rerender({ data: changedData })

    expect(mockedModule.synchronization.updateLocalData).toHaveBeenLastCalledWith(changedData, 4)
  })
})

function createPort(): ChecklistSynchronizationPort {
  return {
    applyRemoteSnapshot: vi.fn(async () => ({ outcome: 'applied' as const, skippedOperations: 0 })),
    onBeforeExternalReplay: vi.fn(() => () => undefined),
    captureSnapshot: vi.fn(() => ({
      data: DEFAULT_CHECKLIST_DATA,
      operationVersion: 0,
      operations: [],
    })),
    acknowledgeOperationsThrough: vi.fn(),
    restorePendingOperations: vi.fn(),
  }
}
