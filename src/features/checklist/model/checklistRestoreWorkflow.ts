import type { ChecklistContentSnapshot, ChecklistData } from '../../../shared/data/checklistData'
import type { RestoreDefaultsResult, UndoRestoreResult } from '../checklistContracts'
import type { ChecklistStorageAdapter, ChecklistRevision } from '../persistence/storage'
import {
  createRestoreSession,
  hasChecklistContentChanged,
  type ChecklistRestoreSession,
  type ChecklistRestoreSessionStore,
  type ChecklistRestoreState,
  type DiscardRestoreResult,
} from '../persistence/checklistRestoreBackup'

export interface ChecklistRestoreWorkflowOptions {
  restoreStore?: ChecklistRestoreSessionStore
  createDefaultContent?: (now: Date) => ChecklistContentSnapshot
  now: () => Date
  adapter: Pick<ChecklistStorageAdapter, 'isNewer'>
  getChecklistState: () => { data: ChecklistData; revision: ChecklistRevision }
  synchronizeStoredChecklist: () => Promise<void>
  applyAndPersistSnapshot: (snapshot: ChecklistContentSnapshot) => Promise<boolean>
  onStateChange: () => void
}

export interface ChecklistRestoreWorkflow {
  getState: () => ChecklistRestoreState
  refresh: () => void
  start: () => void
  stop: () => void
  restoreDefaults: () => Promise<RestoreDefaultsResult>
  undoRestore: (overwrite?: boolean) => Promise<UndoRestoreResult>
  discardRestore: () => DiscardRestoreResult
}

export function createChecklistRestoreWorkflow({
  restoreStore,
  createDefaultContent,
  now,
  adapter,
  getChecklistState,
  synchronizeStoredChecklist,
  applyAndPersistSnapshot,
  onStateChange,
}: ChecklistRestoreWorkflowOptions): ChecklistRestoreWorkflow {
  let restoreSession: ChecklistRestoreSession | null = null
  let restoreState: ChecklistRestoreState = {
    sessionId: null,
    hasRestoreBackup: false,
    hasChangesSinceRestore: false,
  }
  let unsubscribe: (() => void) | null = null
  let active = false

  const refresh = () => {
    const currentData = restoreSession ? getChecklistState().data : null
    const next: ChecklistRestoreState = {
      sessionId: restoreSession?.id ?? null,
      hasRestoreBackup: restoreSession !== null,
      hasChangesSinceRestore:
        restoreSession && currentData
          ? hasChecklistContentChanged(currentData, restoreSession.restored) &&
            hasChecklistContentChanged(currentData, restoreSession.before)
          : false,
    }
    const changed =
      next.sessionId !== restoreState.sessionId ||
      next.hasRestoreBackup !== restoreState.hasRestoreBackup ||
      next.hasChangesSinceRestore !== restoreState.hasChangesSinceRestore
    if (changed) restoreState = next
    return changed
  }

  const setRestoreSession = (session: ChecklistRestoreSession | null) => {
    restoreSession = session
    if (refresh()) onStateChange()
  }

  const validateRestoreSession = (stored: ChecklistRestoreSession | null) => {
    if ((restoreSession?.id ?? null) === (stored?.id ?? null)) return true
    setRestoreSession(stored)
    return false
  }

  const restoreDefaults = async (): Promise<RestoreDefaultsResult> => {
    if (!restoreStore || !createDefaultContent) return 'backup-failed'
    await synchronizeStoredChecklist()

    const stored = restoreStore.load()
    if (!validateRestoreSession(stored)) return 'conflict'
    const timestamp = now()
    const restored = createDefaultContent(timestamp)
    const currentState = getChecklistState()
    const session = stored
      ? { ...stored, restored: structuredClone(restored), checklistRevision: currentState.revision }
      : createRestoreSession(currentState.data, restored, timestamp, currentState.revision)
    if (!restoreStore.save(session, stored?.id ?? null)) {
      setRestoreSession(restoreStore.load())
      return 'backup-failed'
    }

    setRestoreSession(session)
    if (!(await applyAndPersistSnapshot(session.restored))) return 'persistence-failed'

    const persistedSession = { ...session, checklistRevision: getChecklistState().revision }
    if (!restoreStore.save(persistedSession, session.id)) {
      setRestoreSession(restoreStore.load())
      return 'persistence-failed'
    }
    setRestoreSession(persistedSession)
    return 'success'
  }

  const undoRestore = async (overwrite = false): Promise<UndoRestoreResult> => {
    if (!restoreStore) return 'backup-missing'
    await synchronizeStoredChecklist()

    const session = restoreStore.load()
    if (!session) {
      setRestoreSession(null)
      return 'backup-missing'
    }
    if (!validateRestoreSession(session)) return 'conflict'
    const currentState = getChecklistState()
    if (
      session.checklistRevision &&
      adapter.isNewer(session.checklistRevision, currentState.revision)
    ) {
      return 'conflict'
    }

    const isAlreadyUndone = !hasChecklistContentChanged(currentState.data, session.before)
    const hasPostRestoreChanges =
      hasChecklistContentChanged(currentState.data, session.restored) && !isAlreadyUndone
    if (hasPostRestoreChanges && !overwrite) return 'changes-detected'
    if (restoreStore.load()?.id !== session.id) {
      setRestoreSession(restoreStore.load())
      return 'conflict'
    }

    if (!isAlreadyUndone) {
      if (!(await applyAndPersistSnapshot(session.before))) return 'persistence-failed'
    }

    const cleared = restoreStore.clear(session.id)
    if (cleared === 'conflict' || cleared === 'missing') {
      setRestoreSession(restoreStore.load())
      return 'conflict'
    }
    if (cleared === 'failed') return 'cleanup-failed'
    setRestoreSession(null)
    return 'success'
  }

  const discardRestore = (): DiscardRestoreResult => {
    if (!restoreStore) return 'backup-missing'
    const session = restoreStore.load()
    if (!session) {
      setRestoreSession(null)
      return 'backup-missing'
    }
    if (!validateRestoreSession(session)) return 'conflict'
    const cleared = restoreStore.clear(session.id)
    if (cleared === 'conflict') {
      setRestoreSession(restoreStore.load())
      return 'conflict'
    }
    if (cleared === 'missing') {
      setRestoreSession(null)
      return 'backup-missing'
    }
    if (cleared === 'failed') return 'cleanup-failed'
    setRestoreSession(null)
    return 'success'
  }

  return {
    getState: () => restoreState,
    refresh,
    start: () => {
      active = true
      if (restoreStore && !unsubscribe) {
        unsubscribe = restoreStore.subscribe(() => {
          if (active) setRestoreSession(restoreStore.load())
        })
      }
      setRestoreSession(restoreStore?.load() ?? null)
    },
    stop: () => {
      active = false
      unsubscribe?.()
      unsubscribe = null
    },
    restoreDefaults,
    undoRestore,
    discardRestore,
  }
}
