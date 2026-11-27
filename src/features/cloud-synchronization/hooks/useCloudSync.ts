import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { ChecklistData } from '../../../shared/data/checklistData'
import type { ChecklistSynchronizationPort } from '../../checklist/checklistContracts'
import { createCloudSynchronization, type CloudSynchronization } from '../cloudSynchronization'
import type { CloudSyncViewState } from '../cloudSyncContracts'

interface UseCloudSyncOptions {
  data: ChecklistData
  syncPort: ChecklistSynchronizationPort
}

export function useCloudSync({ data, syncPort }: UseCloudSyncOptions): CloudSyncViewState {
  const synchronizationRef = useRef<CloudSynchronization | null>(null)
  if (!synchronizationRef.current) {
    synchronizationRef.current = createCloudSynchronization({
      initialData: data,
      syncPort,
    })
  }
  const synchronization = synchronizationRef.current
  const snapshot = useSyncExternalStore(
    synchronization.subscribe,
    synchronization.getSnapshot,
    synchronization.getSnapshot,
  )

  useEffect(() => {
    synchronization.start()
    return () => synchronization.stop()
  }, [synchronization])

  useEffect(() => {
    const operations = syncPort.captureSnapshot().operations
    const pendingOperationVersion = operations.reduce<number | null>(
      (highest, operation) => Math.max(highest ?? 0, operation.version),
      null,
    )
    synchronization.updateLocalData(data, pendingOperationVersion)
  }, [data, syncPort, synchronization])

  return {
    isConfigured: snapshot.isConfigured,
    syncStatus: snapshot.syncStatus,
    lastSyncTime: snapshot.lastSyncTime,
    syncError: snapshot.syncError,
    hasPendingLocalChanges: snapshot.hasPendingLocalChanges,
    backgroundSyncStatus: snapshot.backgroundSyncStatus,
    requiresDatabaseUpgrade: snapshot.requiresDatabaseUpgrade,
    recoveryStatus: snapshot.recoveryStatus,
    recoveryRemoteUpdatedAt: snapshot.recoveryRemoteUpdatedAt,
    onSetupSupabase: synchronization.configure,
    onTriggerSync: synchronization.syncNow,
    onRetryQueuedOrder: snapshot.retryQueuedOrder,
    onTeardownSupabase: synchronization.disconnect,
    onClearSyncError: synchronization.clearError,
    onRecoverPending: synchronization.recoverPending,
  }
}
