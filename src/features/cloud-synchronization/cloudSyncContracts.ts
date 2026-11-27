import type { ChecklistData } from '../../shared/data/checklistData'

export interface SupabaseConfig {
  projectId: string
  anonKey: string
}

export interface CloudSyncCursor {
  projectId: string
  lastSeenAt: string | null
  lastSuccessfulSyncAt: string | null
}

export type SyncStatus = 'disconnected' | 'connecting' | 'connected' | 'syncing' | 'error'

export type CloudBackgroundSyncStatus =
  | 'inactive'
  | 'checking'
  | 'ready'
  | 'pending'
  | 'error'
  | 'conflict'
  | 'upgrade-required'
  | 'capability-unknown'
  | 'preserved-other-project'
  | 'preserved-pending'
  | 'unsupported'
  | 'blocked'

export type CloudSyncRecoveryStatus = 'none' | 'pending' | 'conflict'

export interface CloudSynchronizationSnapshot {
  retryQueuedOrder?: () => Promise<void>
  isConfigured: boolean
  syncStatus: SyncStatus
  lastSyncTime: string | null
  syncError: string | null
  hasPendingLocalChanges: boolean
  backgroundSyncStatus: CloudBackgroundSyncStatus
  requiresDatabaseUpgrade: boolean
  recoveryStatus: CloudSyncRecoveryStatus
  recoveryRemoteUpdatedAt: string | null
}

export type CloudSyncRuntimeEvent =
  { type: 'sync-updated'; updatedAt: string } | { type: 'config-changed' }

export type CloudSynchronizationCommandResult = { ok: true } | { ok: false; error: string }

export interface CloudSyncViewState {
  isConfigured: boolean
  syncStatus: CloudSynchronizationSnapshot['syncStatus']
  lastSyncTime: string | null
  syncError: string | null
  hasPendingLocalChanges: boolean
  backgroundSyncStatus: CloudSynchronizationSnapshot['backgroundSyncStatus']
  requiresDatabaseUpgrade: boolean
  recoveryStatus?: CloudSyncRecoveryStatus
  recoveryRemoteUpdatedAt?: string | null
  onSetupSupabase: (
    projectUrl: string,
    anonKey: string,
  ) => Promise<CloudSynchronizationCommandResult>
  onTriggerSync: () => Promise<CloudSynchronizationCommandResult>
  onRetryQueuedOrder?: () => Promise<void>
  onTeardownSupabase: () => Promise<CloudSynchronizationCommandResult>
  onClearSyncError: () => void
  onRecoverPending?: () => Promise<CloudSynchronizationCommandResult>
}

export type ValidateResult =
  | { ok: true }
  | {
      ok: false
      reason: 'network' | 'auth' | 'table_missing' | 'table_schema' | 'table_permission' | 'unknown'
      detail?: string
    }

export interface CloudPushResult {
  outcome: 'applied' | 'conflict'
  updatedAt: string | null
}

export interface CloudSynchronizationRemoteAdapter {
  validate: (projectUrl: string, anonKey: string) => Promise<ValidateResult>
  supportsConditionalWrite: (config: SupabaseConfig) => Promise<boolean>
  pull: (config: SupabaseConfig) => Promise<{ data: ChecklistData; updatedAt: string } | null>
  push: (
    config: SupabaseConfig,
    data: Record<string, unknown>,
    options?: { expectedUpdatedAt: string | null; signal?: AbortSignal },
  ) => Promise<CloudPushResult>
  subscribe: (config: SupabaseConfig, onChange: () => void) => (() => void) | null
  reset: () => void
  classifyError: (error: unknown) => string
  isRetryableError: (error: unknown) => boolean
}

export interface CloudSynchronizationMetadataAdapter {
  loadConfig: () => SupabaseConfig | null
  saveConfig: (config: SupabaseConfig) => void
  clearConfig: (expectedConfig?: SupabaseConfig) => boolean
  loadCursor: (config: SupabaseConfig | null) => CloudSyncCursor | null
  saveCursor: (cursor: CloudSyncCursor) => boolean
}

export interface CloudSynchronizationRuntime {
  setTimeout: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>
  clearTimeout: (timer: ReturnType<typeof setTimeout>) => void
  setInterval: (callback: () => void, delay: number) => ReturnType<typeof setInterval>
  clearInterval: (timer: ReturnType<typeof setInterval>) => void
  isDocumentHidden: () => boolean
  subscribeOnline: (listener: () => void) => () => void
  subscribeVisibility: (listener: () => void) => () => void
  subscribeCrossTab: (listener: (event: CloudSyncRuntimeEvent) => void) => () => void
  broadcast: (event: CloudSyncRuntimeEvent) => void
  now: () => Date
}
