import type {
  ChecklistContentSnapshot,
  ChecklistCycle,
  ChecklistData,
  ChecklistItem,
  ChecklistSettings,
  ChecklistUiPreferences,
} from '../../shared/data/checklistData'

export type TabType = ChecklistCycle

export type ChecklistTransition =
  | { kind: 'add-item'; cycle: ChecklistCycle; item: ChecklistItem }
  | { kind: 'set-item-completed'; cycle: ChecklistCycle; id: string; isCompleted: boolean }
  | { kind: 'edit-item'; cycle: ChecklistCycle; id: string; text: string; tags: string[] }
  | { kind: 'remove-item'; cycle: ChecklistCycle; id: string }
  | { kind: 'set-item-hidden'; cycle: ChecklistCycle; id: string; isHidden: boolean }
  | { kind: 'reorder-item'; cycle: ChecklistCycle; activeId: string; overId: string }
  | { kind: 'manual-reset'; cycle: ChecklistCycle; now: Date }
  | { kind: 'apply-due-resets'; now: Date }
  | { kind: 'restore-checklist-content'; snapshot: ChecklistContentSnapshot }
  | { kind: 'replace-data'; data: ChecklistData }
  | { kind: 'update-settings'; partial: Partial<ChecklistSettings> }
  | { kind: 'update-ui-preferences'; partial: Partial<ChecklistUiPreferences> }

export interface ChecklistPendingOperation {
  version: number
  transition: ChecklistTransition
}

export interface ChecklistSynchronizationResult {
  outcome: 'applied' | 'ignored' | 'merged'
  skippedOperations: number
}

export interface ChecklistSynchronizationPort {
  applyRemoteSnapshot: (data: ChecklistData) => Promise<ChecklistSynchronizationResult>
  onBeforeExternalReplay: (prepare: () => Promise<void> | undefined) => () => void
  captureSnapshot: () => {
    data: ChecklistData
    operationVersion: number
    operations: ChecklistPendingOperation[]
  }
  acknowledgeOperationsThrough: (operationVersion: number) => void
  restorePendingOperations: (operations: ChecklistPendingOperation[]) => void
}

export type RestoreDefaultsResult = 'success' | 'backup-failed' | 'persistence-failed' | 'conflict'
export type UndoRestoreResult =
  | 'success'
  | 'backup-missing'
  | 'changes-detected'
  | 'persistence-failed'
  | 'cleanup-failed'
  | 'conflict'

export interface RestoreDefaultsControls {
  onRestoreDefaults: () => Promise<RestoreDefaultsResult>
  onUndoRestoreDefaults: (overwrite?: boolean) => Promise<UndoRestoreResult>
  hasRestoreBackup: boolean
  hasChangesSinceRestore: boolean
}
