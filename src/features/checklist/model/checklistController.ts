import type {
  ChecklistSettings,
  ChecklistData,
  ChecklistContentSnapshot,
  ChecklistItem,
  ChecklistCycle,
  ChecklistUiPreferences,
} from '../../../shared/data/checklistData'
import type { ChecklistTransition } from '../checklistContracts'
import { replayChecklistOperations } from './checklistOperationReplay'
import type {
  ChecklistPendingOperation,
  ChecklistSynchronizationPort,
  ChecklistSynchronizationResult,
  RestoreDefaultsResult,
  UndoRestoreResult,
} from '../checklistContracts'
import { applyChecklistTransition } from './checklistTransitions'
import {
  type ChecklistStorageAdapter,
  type StoredChecklistSnapshot,
  EMPTY_CHECKLIST_REVISION,
} from '../persistence/storage'
import {
  type ChecklistRestoreSessionStore,
  type ChecklistRestoreState,
  type DiscardRestoreResult,
} from '../persistence/checklistRestoreBackup'
import { createChecklistRestoreWorkflow } from './checklistRestoreWorkflow'

type PersistenceStatus = 'saved' | 'pending' | 'error'

export interface ChecklistControllerOptions {
  initialData: ChecklistData
  adapter: ChecklistStorageAdapter
  restoreStore?: ChecklistRestoreSessionStore
  createDefaultContent?: (now: Date) => ChecklistContentSnapshot
  now?: () => Date
  onConflict?: (skippedOperations: number) => void
}

export interface ChecklistController {
  getSnapshot: () => ChecklistData
  subscribe: (listener: () => void) => () => void
  start: () => Promise<void>
  stop: () => void
  flush: () => Promise<void>
  flushNow: () => void
  getPersistenceStatus: () => PersistenceStatus
  getPersistenceError: () => string | null
  getRestoreState: () => ChecklistRestoreState
  syncPort: ChecklistSynchronizationPort
  updateSettings: (partial: Partial<ChecklistSettings>) => void
  updateUiPreferences: (partial: Partial<ChecklistUiPreferences>) => void
  toggleItem: (cycle: ChecklistCycle, id: string) => void
  addItem: (cycle: ChecklistCycle, item: ChecklistItem) => void
  editItem: (cycle: ChecklistCycle, id: string, text: string, tags: string[]) => void
  removeItem: (cycle: ChecklistCycle, id: string) => void
  setItemHidden: (cycle: ChecklistCycle, id: string, isHidden: boolean) => void
  reorderItem: (cycle: ChecklistCycle, activeId: string, overId: string) => void
  manualReset: (cycle: ChecklistCycle, now: Date) => void
  applyDueResets: (now: Date) => void
  restoreDefaults: () => Promise<RestoreDefaultsResult>
  undoRestore: (overwrite?: boolean) => Promise<UndoRestoreResult>
  discardRestore: () => DiscardRestoreResult
  replaceData: (data: ChecklistData) => void
}

export function createChecklistController({
  initialData,
  adapter,
  restoreStore,
  createDefaultContent,
  now = () => new Date(),
  onConflict,
}: ChecklistControllerOptions): ChecklistController {
  let data = initialData
  let revision = EMPTY_CHECKLIST_REVISION
  let persistenceStatus: PersistenceStatus = 'saved'
  let persistenceError: string | null = null
  let stopped = false
  let started = false
  let lifecycleVersion = 0
  let needsPersist = false
  let operationVersion = 0
  let pendingOperations: ChecklistPendingOperation[] = []
  let prepareExternalReplay: (() => Promise<void> | undefined) | null = null
  let unsubscribe: (() => void) | null = null
  const listeners = new Set<() => void>()

  const notify = () => listeners.forEach((listener) => listener())

  const setPersistence = (status: PersistenceStatus, error: string | null = null) => {
    persistenceStatus = status
    persistenceError = error
    notify()
  }

  const persist = async (snapshot: ChecklistData = data): Promise<void> => {
    if (stopped || !started) return
    setPersistence('pending', null)
    try {
      const saved = adapter.save(snapshot, revision)
      if (stopped) return
      revision = saved.revision
      if (data === snapshot) {
        needsPersist = false
        setPersistence('saved', null)
      } else setPersistence('pending', null)
    } catch (error: unknown) {
      if (stopped) return
      setPersistence('error', error instanceof Error ? error.message : String(error))
    }
    if (!stopped && data !== snapshot && persistenceStatus !== 'error') await persist(data)
  }

  const schedulePersist = () => {
    void persist(data)
  }

  const apply = (transition: ChecklistTransition, queue = true) => {
    const next = applyChecklistTransition(data, transition)
    if (next === data) return
    data = next
    if (queue) {
      operationVersion += 1
      pendingOperations.push({ version: operationVersion, transition })
    }
    needsPersist = true
    restoreWorkflow.refresh()
    notify()
    schedulePersist()
  }

  const mergeExternal = async (
    snapshot: StoredChecklistSnapshot,
    shouldPersist: boolean,
  ): Promise<ChecklistSynchronizationResult> => {
    if (!adapter.isNewer(snapshot.revision, revision))
      return { outcome: 'ignored', skippedOperations: 0 }
    const version = lifecycleVersion
    const preparation = pendingOperations.length ? prepareExternalReplay?.() : undefined
    if (preparation) {
      await preparation
      if (stopped || version !== lifecycleVersion || !adapter.isNewer(snapshot.revision, revision))
        return { outcome: 'ignored', skippedOperations: 0 }
    }
    const operations = pendingOperations
    const { merged, changed, retainedOperations, skippedOperations } = replayChecklistOperations(
      snapshot.data,
      operations,
    )
    pendingOperations = retainedOperations
    revision = snapshot.revision
    data = merged
    restoreWorkflow.refresh()
    notify()
    if (skippedOperations > 0) onConflict?.(skippedOperations)
    const didMerge = changed
    if (shouldPersist || didMerge) await persist(data)
    return {
      outcome: didMerge ? 'merged' : 'applied',
      skippedOperations,
    }
  }

  const mergeRemote = async (
    remoteData: ChecklistData,
  ): Promise<ChecklistSynchronizationResult> => {
    if (stopped) return { outcome: 'ignored', skippedOperations: 0 }

    const { merged, changed, retainedOperations, skippedOperations } = replayChecklistOperations(
      remoteData,
      pendingOperations,
    )
    pendingOperations = retainedOperations
    data = merged
    needsPersist = true
    restoreWorkflow.refresh()
    notify()
    if (skippedOperations > 0) onConflict?.(skippedOperations)
    await persist(data)
    return {
      outcome: changed ? 'merged' : 'applied',
      skippedOperations,
    }
  }

  const subscribeToExternalChanges = () => {
    if (unsubscribe) return
    unsubscribe = adapter.subscribe((snapshot) => {
      if (stopped || !adapter.isNewer(snapshot.revision, revision)) return
      void mergeExternal(snapshot, false)
    })
  }

  const synchronizeStoredChecklist = async () => {
    const snapshot = adapter.load().snapshot
    if (adapter.isNewer(snapshot.revision, revision)) {
      await mergeExternal(snapshot, false)
    }
  }

  const flush = async () => {
    if (stopped) return
    if (persistenceStatus !== 'saved') await persist(data)
  }

  const restoreWorkflow = createChecklistRestoreWorkflow({
    restoreStore,
    createDefaultContent,
    now,
    adapter,
    getChecklistState: () => ({ data, revision }),
    synchronizeStoredChecklist,
    applyAndPersistSnapshot: async (snapshot) => {
      apply({ kind: 'restore-checklist-content', snapshot })
      await flush()
      return persistenceStatus === 'saved'
    },
    onStateChange: notify,
  })

  const controller: ChecklistController = {
    getSnapshot: () => data,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: async () => {
      if (started) return
      stopped = false
      const version = ++lifecycleVersion
      started = true
      subscribeToExternalChanges()
      restoreWorkflow.start()
      try {
        const snapshot = adapter.load().snapshot
        if (stopped || version !== lifecycleVersion) return
        if (adapter.isNewer(snapshot.revision, revision)) {
          revision = snapshot.revision
          const operations = pendingOperations
          const { merged, retainedOperations, skippedOperations } = replayChecklistOperations(
            snapshot.data,
            operations,
          )
          pendingOperations = retainedOperations
          data = merged
          needsPersist = merged !== snapshot.data
          restoreWorkflow.refresh()
          if (skippedOperations > 0) onConflict?.(skippedOperations)
          notify()
        }
      } catch (error: unknown) {
        if (!stopped)
          setPersistence('error', error instanceof Error ? error.message : String(error))
      } finally {
        if (version === lifecycleVersion) {
          if (!stopped && (needsPersist || persistenceStatus !== 'saved')) await persist(data)
        }
      }
    },
    stop: () => {
      stopped = true
      started = false
      lifecycleVersion += 1
      listeners.clear()
      unsubscribe?.()
      unsubscribe = null
      restoreWorkflow.stop()
    },
    flush,
    flushNow: () => {
      if (!stopped) adapter.save(data, revision)
    },
    getPersistenceStatus: () => persistenceStatus,
    getPersistenceError: () => persistenceError,
    getRestoreState: restoreWorkflow.getState,
    syncPort: {
      applyRemoteSnapshot: mergeRemote,
      onBeforeExternalReplay: (prepare) => {
        prepareExternalReplay = prepare
        return () => {
          if (prepareExternalReplay === prepare) prepareExternalReplay = null
        }
      },
      captureSnapshot: () => ({
        data,
        operationVersion,
        operations: structuredClone(pendingOperations),
      }),
      acknowledgeOperationsThrough: (acknowledgedVersion) => {
        pendingOperations = pendingOperations.filter(
          (operation) => operation.version > acknowledgedVersion,
        )
      },
      restorePendingOperations: (operations) => {
        if (operations.length === 0) return
        const restored = structuredClone(operations)
        const operationKey = (operation: ChecklistPendingOperation) =>
          `${operation.version}:${JSON.stringify(operation.transition)}`
        const existingKeys = new Set(pendingOperations.map(operationKey))
        const missingRestored = restored.filter(
          (operation) => !existingKeys.has(operationKey(operation)),
        )
        if (missingRestored.length === 0) {
          operationVersion = Math.max(
            operationVersion,
            ...restored.map((operation) => operation.version),
          )
          return
        }
        const restoredMax = Math.max(...restored.map((operation) => operation.version), 0)
        const restoredKeys = new Set(restored.map(operationKey))
        const current = pendingOperations
          .filter((operation) => !restoredKeys.has(operationKey(operation)))
          .map((operation, index) => ({
            ...operation,
            version: restoredMax + index + 1,
          }))
        pendingOperations = [...restored, ...current]
        operationVersion = Math.max(operationVersion, restoredMax + current.length)
      },
    },
    updateSettings: (partial) => {
      apply({ kind: 'update-settings', partial })
      if (partial.serverRegion) apply({ kind: 'apply-due-resets', now: now() })
    },
    updateUiPreferences: (partial) => apply({ kind: 'update-ui-preferences', partial }),
    toggleItem: (cycle, id) => {
      const item = data[cycle].find((candidate) => candidate.id === id)
      if (item) apply({ kind: 'set-item-completed', cycle, id, isCompleted: !item.isCompleted })
    },
    addItem: (cycle, item) => apply({ kind: 'add-item', cycle, item }),
    editItem: (cycle, id, text, tags) => apply({ kind: 'edit-item', cycle, id, text, tags }),
    removeItem: (cycle, id) => apply({ kind: 'remove-item', cycle, id }),
    setItemHidden: (cycle, id, isHidden) => apply({ kind: 'set-item-hidden', cycle, id, isHidden }),
    reorderItem: (cycle, activeId, overId) =>
      apply({ kind: 'reorder-item', cycle, activeId, overId }),
    manualReset: (cycle, timestamp = now()) =>
      apply({ kind: 'manual-reset', cycle, now: timestamp }),
    applyDueResets: (timestamp = now()) => apply({ kind: 'apply-due-resets', now: timestamp }),
    restoreDefaults: restoreWorkflow.restoreDefaults,
    undoRestore: restoreWorkflow.undoRestore,
    discardRestore: restoreWorkflow.discardRestore,
    replaceData: (nextData) => {
      apply({ kind: 'replace-data', data: nextData })
    },
  }

  return controller
}
