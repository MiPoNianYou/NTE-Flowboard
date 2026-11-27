import { createDefaultChecklistData, DEFAULT_CHECKLIST_DATA } from '../checklist/model/defaultData'
import type { ChecklistData } from '../../shared/data/checklistData'
import type { CloudSynchronizationCommandResult, SupabaseConfig } from './cloudSyncContracts'
import { compareSyncTimestamps } from './backgroundSyncProtocol'

export type RetryKind = 'pull' | 'push'
type SyncIntentKind = 'pull' | 'push' | 'sync'

export interface QueuedOrderRetry {
  changeId: string
  updatedAt: string
}

export interface SyncIntent {
  kind: SyncIntentKind
  forcePull: boolean
  skipFirstImport: boolean
  skipUnchangedPush?: boolean
  replayQueued?: 'resume' | 'manual' | QueuedOrderRetry
}

export interface PullResult {
  succeeded: boolean
  imported: boolean
  merged: boolean
  remoteData?: ChecklistData
  remoteUpdatedAt?: string
  skippedOperations?: number
  confirmedBackgroundWrite?: boolean
}

export type PushAttemptResult =
  | { outcome: 'applied'; command: CloudSynchronizationCommandResult }
  | { outcome: 'deferred' }
  | {
      outcome: 'conflict'
      command: CloudSynchronizationCommandResult
      stagedChangeId: string | null
    }

export function mergeIntents(current: SyncIntent | null, incoming: SyncIntent): SyncIntent {
  if (!current || typeof incoming.replayQueued === 'object') return incoming
  if (typeof current.replayQueued === 'object') return current
  const kind = current.kind === incoming.kind ? current.kind : 'sync'
  const skipUnchangedPush =
    current.skipUnchangedPush === false || incoming.skipUnchangedPush === false
      ? false
      : (current.skipUnchangedPush ?? incoming.skipUnchangedPush)
  const replayQueued =
    current.replayQueued === 'manual' || incoming.replayQueued === 'manual'
      ? 'manual'
      : (current.replayQueued ?? incoming.replayQueued)
  return {
    kind,
    forcePull: current.forcePull || incoming.forcePull,
    skipFirstImport: current.skipFirstImport || incoming.skipFirstImport,
    ...(skipUnchangedPush === undefined ? {} : { skipUnchangedPush }),
    ...(replayQueued && { replayQueued }),
  }
}

export function shouldImportRemote(
  updatedAt: string,
  lastSeenTime: string | null,
  skipFirstImport: boolean,
): boolean {
  return lastSeenTime === null
    ? !skipFirstImport
    : compareSyncTimestamps(updatedAt, lastSeenTime) > 0
}

export function shouldImportInitialRemoteData(data: ChecklistData): boolean {
  const defaults = [DEFAULT_CHECKLIST_DATA, createDefaultChecklistData('en-US')]
  return defaults.some(
    (defaultData) =>
      JSON.stringify(data.daily) === JSON.stringify(defaultData.daily) &&
      JSON.stringify(data.weekly) === JSON.stringify(defaultData.weekly) &&
      JSON.stringify(data.monthly) === JSON.stringify(defaultData.monthly),
  )
}

export interface CloudSyncPolicyOptions {
  getConfig: () => { config: SupabaseConfig; version: number } | null
  getSessionVersion: () => number
  getSyncError: () => string | null
  getFailureMessage: () => string
  markSyncStarted: () => void
  onMissingConfiguration: () => void
  hasPendingLocalOperations: () => boolean
  onStalePushSkipped: () => void
  canSkipUnchangedPush: (config: SupabaseConfig, version: number, data: ChecklistData) => boolean
  canSkipConflictRetry: (config: SupabaseConfig, version: number, data: ChecklistData) => boolean
  acknowledgeConflict: (
    config: SupabaseConfig,
    version: number,
    changeId: string,
    updatedAt: string,
    isCurrent: () => boolean,
  ) => Promise<boolean>
  performPush: (
    config: SupabaseConfig,
    version: number,
    allowSnapshotWrite?: true,
  ) => Promise<PushAttemptResult>
  performPull: (
    config: SupabaseConfig,
    version: number,
    force: boolean,
    skipFirstImport: boolean,
    replayQueued?: SyncIntent['replayQueued'],
  ) => Promise<PullResult>
  onRepeatedConflict: () => CloudSynchronizationCommandResult
}

export function createCloudSyncPolicy({
  getConfig,
  getSessionVersion,
  getSyncError,
  getFailureMessage,
  markSyncStarted,
  onMissingConfiguration,
  hasPendingLocalOperations,
  onStalePushSkipped,
  canSkipUnchangedPush,
  canSkipConflictRetry,
  acknowledgeConflict,
  performPush,
  performPull,
  onRepeatedConflict,
}: CloudSyncPolicyOptions) {
  const pushWithConflictResolution = async (
    config: SupabaseConfig,
    version: number,
    isCurrent: () => boolean,
    allowSnapshotWrite?: true,
  ): Promise<CloudSynchronizationCommandResult> => {
    const firstAttempt = await performPush(config, version, allowSnapshotWrite)
    if (!isCurrent()) return { ok: false, error: 'cancelled' }
    if (firstAttempt.outcome === 'applied') return firstAttempt.command

    const conflictPull = await (firstAttempt.outcome === 'deferred'
      ? performPull(config, version, true, false, 'resume')
      : performPull(config, version, true, false))
    if (!isCurrent()) return { ok: false, error: 'cancelled' }
    if (!conflictPull.succeeded) {
      return { ok: false, error: getSyncError() ?? getFailureMessage() }
    }
    if ((conflictPull.skippedOperations ?? 0) > 0) return onRepeatedConflict()
    if (
      firstAttempt.outcome === 'deferred' &&
      conflictPull.remoteData &&
      canSkipUnchangedPush(config, version, conflictPull.remoteData)
    ) {
      return { ok: true }
    }
    if (
      firstAttempt.outcome === 'conflict' &&
      !conflictPull.merged &&
      conflictPull.skippedOperations === 0 &&
      conflictPull.remoteData &&
      conflictPull.remoteUpdatedAt &&
      firstAttempt.stagedChangeId &&
      canSkipConflictRetry(config, version, conflictPull.remoteData)
    ) {
      const acknowledged = firstAttempt.stagedChangeId
        ? await acknowledgeConflict(
            config,
            version,
            firstAttempt.stagedChangeId,
            conflictPull.remoteUpdatedAt,
            isCurrent,
          )
        : true
      if (!isCurrent()) return { ok: false, error: 'cancelled' }
      if (acknowledged && canSkipConflictRetry(config, version, conflictPull.remoteData)) {
        return { ok: true }
      }
      if (canSkipConflictRetry(config, version, conflictPull.remoteData)) {
        return onRepeatedConflict()
      }
    }
    const retry = await performPush(config, version, allowSnapshotWrite)
    if (!isCurrent()) return { ok: false, error: 'cancelled' }
    return retry.outcome === 'applied' ? retry.command : onRepeatedConflict()
  }

  const execute = async (intent: SyncIntent): Promise<CloudSynchronizationCommandResult> => {
    const active = getConfig()
    if (!active) {
      onMissingConfiguration()
      return { ok: false, error: getFailureMessage() }
    }
    const activeSessionVersion = getSessionVersion()
    const isCurrent = () =>
      getSessionVersion() === activeSessionVersion && getConfig()?.version === active.version
    if (intent.kind === 'push' && !hasPendingLocalOperations()) {
      onStalePushSkipped()
      return { ok: true }
    }
    markSyncStarted()
    if (!isCurrent()) return { ok: false, error: 'cancelled' }

    if (intent.kind === 'push') {
      return pushWithConflictResolution(active.config, active.version, isCurrent)
    }

    const pullArgs = [
      active.config,
      active.version,
      intent.forcePull,
      intent.skipFirstImport,
    ] as const
    const pullResult = await (intent.replayQueued
      ? performPull(...pullArgs, intent.replayQueued)
      : performPull(...pullArgs))
    if (!isCurrent()) return { ok: false, error: 'cancelled' }
    if (!pullResult.succeeded) {
      return { ok: false, error: getSyncError() ?? getFailureMessage() }
    }
    if (typeof intent.replayQueued === 'object') return { ok: true }
    if (pullResult.merged) {
      return pushWithConflictResolution(active.config, active.version, isCurrent, true)
    }
    if (intent.kind === 'sync' && !pullResult.imported) {
      if (
        (intent.skipUnchangedPush || pullResult.confirmedBackgroundWrite) &&
        pullResult.remoteData &&
        canSkipUnchangedPush(active.config, active.version, pullResult.remoteData)
      ) {
        return { ok: true }
      }
      return pushWithConflictResolution(active.config, active.version, isCurrent, true)
    }
    return { ok: true }
  }

  return { execute }
}
