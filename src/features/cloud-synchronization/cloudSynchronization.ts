import type { ChecklistData } from '../../shared/data/checklistData'
import type { ChecklistSynchronizationPort } from '../checklist/checklistContracts'
import { MS } from '../../shared/platform/timing'
import { toOrderedData } from '../../shared/data/checklistSerialization'
import {
  clearSyncConfig,
  isSameSupabaseProject,
  loadCloudSyncCursor,
  loadSupabaseConfig,
  resolveSupabaseUrl,
  saveCloudSyncCursor,
  saveSupabaseConfig,
} from './supabase'
import { createSupabaseRemoteAdapter, SyncError } from './supabaseRemoteAdapter'
import type {
  CloudBackgroundSyncStatus,
  CloudSynchronizationCommandResult,
  CloudSynchronizationMetadataAdapter,
  CloudSynchronizationRemoteAdapter,
  CloudSynchronizationRuntime,
  CloudSynchronizationSnapshot,
  CloudSyncRuntimeEvent,
  SupabaseConfig,
  ValidateResult,
} from './cloudSyncContracts'
import {
  createBrowserBackgroundSyncAdapter,
  findRecoveryReceipt,
  withBackgroundSyncLock,
  type BackgroundSyncAdapter,
  type BackgroundSyncRegistrationState,
  type BackgroundSyncStoredState,
} from './backgroundSync'
import {
  CLOUD_SYNC_REQUEST_TIMEOUT,
  compareSyncTimestamps,
  matchesBackgroundSyncTarget,
} from './backgroundSyncProtocol'
import {
  createBrowserCloudSynchronizationRuntime,
  createCloudSyncBackgroundQueue,
  createCloudSyncIntentQueue,
  createCloudSyncLifecycle,
  type CloudSyncWriteCapability,
  type PreservedBackgroundState,
} from './cloudSyncLifecycle'
import {
  createCloudSyncPolicy,
  shouldImportInitialRemoteData,
  shouldImportRemote,
  type PullResult,
  type PushAttemptResult,
  type QueuedOrderRetry,
  type RetryKind,
  type SyncIntent,
} from './cloudSyncPolicy'
import i18n from '../../shared/i18n/index'

export type {
  CloudBackgroundSyncStatus,
  CloudSynchronizationCommandResult,
  CloudSynchronizationMetadataAdapter,
  CloudSynchronizationRemoteAdapter,
  CloudSynchronizationRuntime,
  CloudSynchronizationSnapshot,
} from './cloudSyncContracts'

const RETRY_DELAYS = [MS.ERROR_RECOVERY, MS.ERROR_RECOVERY * 3, MS.ERROR_RECOVERY * 9] as const
type WriteUnavailableMessageKey =
  | 'cloud.backgroundSync.preservedOtherProject'
  | 'cloud.backgroundSync.preservedPending'
  | 'cloud.backgroundSync.capabilityUnknown'
  | 'cloud.backgroundSync.upgradeRequired'

export interface CloudSynchronizationOptions {
  initialData: ChecklistData
  syncPort: ChecklistSynchronizationPort
  remote?: CloudSynchronizationRemoteAdapter
  metadata?: CloudSynchronizationMetadataAdapter
  runtime?: CloudSynchronizationRuntime
  background?: BackgroundSyncAdapter
}

export interface CloudSynchronization {
  getSnapshot: () => CloudSynchronizationSnapshot
  subscribe: (listener: () => void) => () => void
  start: () => void
  stop: () => void
  updateLocalData: (data: ChecklistData, pendingOperationVersion?: number | null) => void
  configure: (projectUrl: string, anonKey: string) => Promise<CloudSynchronizationCommandResult>
  syncNow: () => Promise<CloudSynchronizationCommandResult>
  disconnect: () => Promise<CloudSynchronizationCommandResult>
  clearError: () => void
  recoverPending: () => Promise<CloudSynchronizationCommandResult>
}

function matchingRecoveryConflict(
  pending: NonNullable<BackgroundSyncStoredState['pending']>,
  result: BackgroundSyncStoredState['lastResult'],
) {
  return pending.status === 'conflict' &&
    result?.status === 'conflict' &&
    result.changeId === pending.id &&
    (!pending.manualRecovery ||
      (result.operationVersion === pending.operationVersion &&
        matchesBackgroundSyncTarget(result, pending)))
    ? result
    : null
}

export function createCloudSynchronization({
  initialData,
  syncPort,
  remote = createSupabaseRemoteAdapter(),
  metadata = createBrowserMetadataAdapter(),
  runtime = createBrowserCloudSynchronizationRuntime(),
  background = createBrowserBackgroundSyncAdapter(),
}: CloudSynchronizationOptions): CloudSynchronization {
  let config = metadata.loadConfig()
  let configVersion = 0
  let configTransitionVersion = 0
  let configureRequestVersion = 0
  let currentData = initialData
  let dataInitialized = false
  let localChangeVersion = 0
  let pendingLocalOperationVersion: number | null = null
  let pendingLocalOperationVersionIsSynthetic = false
  let lastScheduledOperationVersion = 0
  let lastAcknowledgedOperationVersion = 0
  let implicitOperationVersion = 0
  let pendingRemoteEcho: ChecklistData | null = null
  const initialCursor = metadata.loadCursor(config)
  let lastSeenTime = initialCursor?.lastSeenAt ?? null
  let snapshot: CloudSynchronizationSnapshot = {
    isConfigured: Boolean(config),
    syncStatus: config ? 'connecting' : 'disconnected',
    lastSyncTime: initialCursor?.lastSuccessfulSyncAt ?? null,
    syncError: null,
    hasPendingLocalChanges: false,
    backgroundSyncStatus: config ? 'checking' : 'inactive',
    requiresDatabaseUpgrade: false,
    recoveryStatus: 'none',
    recoveryRemoteUpdatedAt: null,
  }
  let started = false
  let sessionVersion = 0
  let startupPhase: 'restore' | 'pull' | 'ready' = 'ready'
  let storedConfigValidation: Promise<CloudSynchronizationCommandResult> | null = null
  let disconnecting = false
  let configTransitioning = false
  let terminalError = false
  let pushTimer: ReturnType<typeof setTimeout> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  let validationTimer: ReturnType<typeof setTimeout> | null = null
  let retryAttempt = 0
  let writeCapability: CloudSyncWriteCapability = 'unknown'
  let writeCapabilityProbe: {
    config: SupabaseConfig
    configVersion: number
    promise: Promise<boolean>
  } | null = null
  let preservedBackgroundState: PreservedBackgroundState = 'none'
  let backgroundRegistration: BackgroundSyncRegistrationState = 'unsupported'
  let recoveryPendingId: string | null = null
  let recoverySnapshotThrough: number | null = null
  let recoveryPersistencePromise: Promise<void> = Promise.resolve()
  let recoveryActionVersion = 0
  let unsubscribeExternalReplay: (() => void) | null = null
  const listeners = new Set<() => void>()
  let enqueueIntent = (_intent: SyncIntent): Promise<CloudSynchronizationCommandResult> =>
    Promise.resolve({ ok: false, error: 'cancelled' })
  let handleExternalConfigChange = () => undefined

  const acknowledgeLocalOperationsThrough = (
    operationVersion: number,
    capturedLocalVersion?: number,
  ) => {
    syncPort.acknowledgeOperationsThrough(operationVersion)
    lastAcknowledgedOperationVersion = Math.max(lastAcknowledgedOperationVersion, operationVersion)
    const latestRemainingOperationVersion = syncPort
      .captureSnapshot()
      .operations.filter((operation) => operation.version > lastAcknowledgedOperationVersion)
      .reduce<number | null>(
        (highest, operation) => Math.max(highest ?? 0, operation.version),
        null,
      )
    if (latestRemainingOperationVersion !== null) {
      pendingLocalOperationVersion = latestRemainingOperationVersion
      pendingLocalOperationVersionIsSynthetic = false
      return
    }
    if (
      pendingLocalOperationVersionIsSynthetic &&
      capturedLocalVersion === localChangeVersion &&
      pendingLocalOperationVersion !== null
    ) {
      lastAcknowledgedOperationVersion = Math.max(
        lastAcknowledgedOperationVersion,
        pendingLocalOperationVersion,
      )
    }
    if (
      !pendingLocalOperationVersionIsSynthetic ||
      pendingLocalOperationVersion === null ||
      pendingLocalOperationVersion <= lastAcknowledgedOperationVersion
    ) {
      pendingLocalOperationVersion = null
      pendingLocalOperationVersionIsSynthetic = false
    }
  }

  const hasPendingLocalOperations = () => {
    const remainingOperations = syncPort
      .captureSnapshot()
      .operations.filter((operation) => operation.version > lastAcknowledgedOperationVersion)
    if (remainingOperations.length > 0) {
      pendingLocalOperationVersion = remainingOperations.reduce(
        (highest, operation) => Math.max(highest, operation.version),
        0,
      )
      pendingLocalOperationVersionIsSynthetic = false
      return true
    }
    if (
      pendingLocalOperationVersionIsSynthetic &&
      pendingLocalOperationVersion !== null &&
      pendingLocalOperationVersion > lastAcknowledgedOperationVersion
    ) {
      return true
    }
    pendingLocalOperationVersion = null
    pendingLocalOperationVersionIsSynthetic = false
    return false
  }

  const updateSnapshot = (partial: Partial<CloudSynchronizationSnapshot>) => {
    const next = { ...snapshot, ...partial }
    if (
      next.isConfigured === snapshot.isConfigured &&
      next.syncStatus === snapshot.syncStatus &&
      next.lastSyncTime === snapshot.lastSyncTime &&
      next.syncError === snapshot.syncError &&
      next.hasPendingLocalChanges === snapshot.hasPendingLocalChanges &&
      next.backgroundSyncStatus === snapshot.backgroundSyncStatus &&
      next.requiresDatabaseUpgrade === snapshot.requiresDatabaseUpgrade &&
      next.recoveryStatus === snapshot.recoveryStatus &&
      next.recoveryRemoteUpdatedAt === snapshot.recoveryRemoteUpdatedAt &&
      next.retryQueuedOrder === snapshot.retryQueuedOrder
    ) {
      return
    }
    snapshot = next
    listeners.forEach((listener) => listener())
  }

  const clearTimer = (timer: ReturnType<typeof setTimeout> | null) => {
    if (timer !== null) runtime.clearTimeout(timer)
  }

  const clearPushTimer = () => {
    clearTimer(pushTimer)
    pushTimer = null
  }

  const resetRetries = () => {
    retryAttempt = 0
    clearTimer(retryTimer)
    retryTimer = null
  }

  const registrationStatus = (): CloudBackgroundSyncStatus => {
    if (backgroundRegistration === 'unsupported') return 'unsupported'
    if (backgroundRegistration === 'blocked') return 'blocked'
    return 'ready'
  }

  const backgroundSyncAvailability = (): {
    status: CloudBackgroundSyncStatus
    writeUnavailableMessageKey: WriteUnavailableMessageKey | null
  } => {
    if (preservedBackgroundState === 'other-project') {
      return {
        status: 'preserved-other-project',
        writeUnavailableMessageKey: 'cloud.backgroundSync.preservedOtherProject',
      }
    }
    if (preservedBackgroundState === 'snapshot-only') {
      return {
        status: 'preserved-pending',
        writeUnavailableMessageKey: 'cloud.backgroundSync.preservedPending',
      }
    }
    if (writeCapability === 'legacy' || writeCapability === 'unavailable') {
      return {
        status: 'upgrade-required',
        writeUnavailableMessageKey: 'cloud.backgroundSync.upgradeRequired',
      }
    }
    if (writeCapability === 'unknown') {
      return {
        status: 'capability-unknown',
        writeUnavailableMessageKey: 'cloud.backgroundSync.capabilityUnknown',
      }
    }
    return { status: registrationStatus(), writeUnavailableMessageKey: null }
  }

  const backgroundStatusForWriteCapability = () => backgroundSyncAvailability().status

  const shouldPreserveBackgroundState = () => preservedBackgroundState !== 'none'

  const canResumeLocalOperations = () =>
    !shouldPreserveBackgroundState() &&
    snapshot.backgroundSyncStatus !== 'error' &&
    hasPendingLocalOperations()

  const isCurrentConfig = (activeConfig: SupabaseConfig, activeConfigVersion: number) =>
    activeConfigVersion === configVersion && config === activeConfig

  const isCurrentSession = (activeSessionVersion: number) =>
    started && activeSessionVersion === sessionVersion

  const isCurrentRecoveryAction = (
    actionVersion: number,
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    activeSessionVersion: number,
  ) =>
    actionVersion === recoveryActionVersion &&
    isCurrentConfig(activeConfig, activeConfigVersion) &&
    isCurrentSession(activeSessionVersion) &&
    !disconnecting &&
    !configTransitioning

  const writeUnavailableMessage = () =>
    i18n.t(
      backgroundSyncAvailability().writeUnavailableMessageKey ??
        'cloud.backgroundSync.upgradeRequired',
    )

  const backgroundQueue = createCloudSyncBackgroundQueue({
    background,
    syncPort,
    getWriteCapability: () => writeCapability,
    setPreservedState: (state) => {
      preservedBackgroundState = state
    },
    getLastSeenTime: () => lastSeenTime,
    setBackgroundRegistration: (state) => {
      backgroundRegistration = state
    },
    shouldPreserveBackgroundState,
    registrationStatus,
    backgroundStatusForWriteCapability,
    updateSnapshot,
    acknowledgeOperationsThrough: (version) => {
      acknowledgeLocalOperationsThrough(version)
      updateSnapshot({ hasPendingLocalChanges: hasPendingLocalOperations() })
    },
    onSnapshotRecovery: (pending, result) => {
      const recovery = pending?.operations.length === 0 ? pending : null
      const conflict = recovery ? matchingRecoveryConflict(recovery, result) : null
      recoverySnapshotThrough = recovery?.manualRecovery
        ? recovery.id === recoveryPendingId
          ? (recoverySnapshotThrough ?? 0)
          : 0
        : null
      recoveryPendingId = recovery?.id ?? null
      if (conflict && !recovery?.manualRecovery) lastSeenTime = conflict.updatedAt
      updateSnapshot({
        recoveryStatus: conflict ? 'conflict' : recovery ? 'pending' : 'none',
        recoveryRemoteUpdatedAt: conflict?.updatedAt ?? null,
        hasPendingLocalChanges: Boolean(recovery) || snapshot.hasPendingLocalChanges,
        syncStatus: recovery ? 'connected' : snapshot.syncStatus,
        syncError: recovery ? null : snapshot.syncError,
        backgroundSyncStatus: recovery
          ? conflict
            ? 'conflict'
            : 'preserved-pending'
          : snapshot.backgroundSyncStatus,
      })
    },
  })

  const refreshWriteCapability = (activeConfig: SupabaseConfig) => {
    const probeConfigVersion = configVersion
    if (
      writeCapabilityProbe?.config === activeConfig &&
      writeCapabilityProbe.configVersion === probeConfigVersion
    ) {
      return writeCapabilityProbe.promise
    }

    const probe = remote
      .supportsConditionalWrite(activeConfig)
      .then((supportsConditionalWrite) => {
        if (config !== activeConfig || configVersion !== probeConfigVersion) return false
        if (supportsConditionalWrite) {
          writeCapability = 'supported'
          updateSnapshot({ requiresDatabaseUpgrade: false })
          return true
        }
        if (writeCapability !== 'unavailable') writeCapability = 'legacy'
        updateSnapshot({
          backgroundSyncStatus: backgroundStatusForWriteCapability(),
          requiresDatabaseUpgrade: true,
        })
        return false
      })
      .catch(() => {
        if (config !== activeConfig || configVersion !== probeConfigVersion) return false
        if (writeCapability !== 'unavailable') writeCapability = 'unknown'
        updateSnapshot({
          backgroundSyncStatus: backgroundStatusForWriteCapability(),
          requiresDatabaseUpgrade: false,
        })
        return false
      })
      .finally(() => {
        if (writeCapabilityProbe?.promise === probe) writeCapabilityProbe = null
      })

    writeCapabilityProbe = {
      config: activeConfig,
      configVersion: probeConfigVersion,
      promise: probe,
    }
    return probe
  }

  const saveSuccessfulSync = (activeConfig: SupabaseConfig, updatedAt: string) => {
    const syncedAt = runtime.now().toISOString()
    lastSeenTime = updatedAt
    metadata.saveCursor({
      projectId: activeConfig.projectId,
      lastSeenAt: updatedAt,
      lastSuccessfulSyncAt: syncedAt,
    })
    updateSnapshot({
      lastSyncTime: syncedAt,
      syncStatus: 'connected',
      syncError: null,
    })
    terminalError = false
    resetRetries()
  }

  const markRecoveryConflict = (updatedAt?: string | null, preserveSyncError = false) => {
    preservedBackgroundState = 'snapshot-only'
    if (updatedAt !== undefined && recoverySnapshotThrough === null) lastSeenTime = updatedAt
    updateSnapshot({
      syncStatus: preserveSyncError ? snapshot.syncStatus : 'connected',
      syncError: preserveSyncError ? snapshot.syncError : null,
      hasPendingLocalChanges: true,
      recoveryStatus: 'conflict',
      recoveryRemoteUpdatedAt: updatedAt ?? null,
      backgroundSyncStatus: 'conflict',
    })
  }

  const isRecoveryQueueMismatch = (error: unknown) =>
    error instanceof Error && error.message === 'RECOVERY_PENDING_MISMATCH'

  const fail = (error: unknown, retryKind: RetryKind) => {
    const message = remote.classifyError(error)
    terminalError = !remote.isRetryableError(error)
    updateSnapshot({ syncStatus: 'error', syncError: message })
    if (terminalError || !started || !config) return

    clearTimer(retryTimer)
    const delay = RETRY_DELAYS[Math.min(retryAttempt, RETRY_DELAYS.length - 1)]
    retryTimer = runtime.setTimeout(() => {
      retryTimer = null
      retryAttempt += 1
      void enqueueIntent({
        kind: retryKind,
        forcePull: retryKind === 'pull',
        skipFirstImport: false,
      })
    }, delay)
  }

  const reportSyncConflict = (retry?: QueuedOrderRetry): CloudSynchronizationCommandResult => {
    const retryQueuedOrder =
      retry &&
      (async () => {
        if (!started || snapshot.retryQueuedOrder !== retryQueuedOrder) return
        updateSnapshot({ retryQueuedOrder: undefined })
        clearPushTimer()
        await enqueue({
          kind: 'pull',
          forcePull: true,
          skipFirstImport: false,
          replayQueued: retry,
        })
      })
    const error = i18n.t('sync.conflict')
    updateSnapshot({
      syncStatus: 'connected',
      syncError: error,
      hasPendingLocalChanges: true,
      backgroundSyncStatus: 'conflict',
      retryQueuedOrder,
    })
    return { ok: false, error }
  }

  const performPush = async (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    activeSessionVersion: number,
    allowSnapshotWrite?: true,
  ): Promise<PushAttemptResult> => {
    const cancelled = { outcome: 'applied', command: { ok: false, error: 'cancelled' } } as const
    const isCurrent = () =>
      isCurrentConfig(activeConfig, activeConfigVersion) &&
      activeSessionVersion === sessionVersion &&
      !disconnecting &&
      !configTransitioning
    if (!isCurrent()) return cancelled
    if (
      writeCapabilityProbe?.config === activeConfig &&
      writeCapabilityProbe.configVersion === activeConfigVersion
    ) {
      await writeCapabilityProbe.promise
    }
    if (!isCurrent()) return cancelled
    if (!allowSnapshotWrite && !hasPendingLocalOperations()) {
      updateSnapshot({ syncStatus: 'connected' })
      return { outcome: 'applied', command: { ok: true } }
    }
    if (backgroundQueue.hasUnresolvedAttempt(activeConfig)) {
      return { outcome: 'applied', command: reportSyncConflict() }
    }
    if (
      writeCapability === 'unknown' ||
      writeCapability === 'unavailable' ||
      shouldPreserveBackgroundState()
    ) {
      updateSnapshot({
        syncStatus: 'connected',
        backgroundSyncStatus: backgroundStatusForWriteCapability(),
      })
      return {
        outcome: 'applied',
        command: {
          ok: false,
          error: writeUnavailableMessage(),
        },
      }
    }

    const captured = syncPort.captureSnapshot()
    const capturedLocalVersion = localChangeVersion
    const expectedUpdatedAt = lastSeenTime
    const foregroundWrite = Boolean(background.settleAttempt)
    let stagedChangeId: string | null = null
    try {
      if (
        background.prepareQueuedWrite &&
        writeCapability === 'supported' &&
        !captured.operations.length
      ) {
        const stored = await background.load([], activeConfig)
        if (!isCurrent()) return cancelled
        if (stored.pending || stored.backlog?.length) return { outcome: 'deferred' }
      }
      const staged = await backgroundQueue.stage(
        activeConfig,
        captured,
        isCurrent,
        foregroundWrite ? 'foreground' : undefined,
      )
      stagedChangeId = staged.changeId
      if (!isCurrent()) {
        if (stagedChangeId && !staged.deferred) {
          await background
            .settleAttempt?.(activeConfig, stagedChangeId, 'not-applied')
            .catch(() => {})
        }
        return cancelled
      }
      if (staged.deferred) return { outcome: 'deferred' }
      const orderedData = toOrderedData(captured.data)
      const signal =
        stagedChangeId && foregroundWrite
          ? globalThis.AbortSignal?.timeout?.(CLOUD_SYNC_REQUEST_TIMEOUT)
          : undefined
      const pushResult =
        writeCapability === 'supported'
          ? await remote.push(activeConfig, orderedData, {
              expectedUpdatedAt,
              ...(signal && { signal }),
            })
          : await remote.push(activeConfig, orderedData)

      if (pushResult.outcome === 'conflict') {
        if (stagedChangeId) {
          await background.settleAttempt?.(activeConfig, stagedChangeId, 'not-applied')
        }
        if (!isCurrent()) return cancelled
        updateSnapshot({
          hasPendingLocalChanges: true,
          backgroundSyncStatus: 'conflict',
        })
        return {
          outcome: 'conflict',
          command: { ok: false, error: 'conflict' },
          stagedChangeId,
        }
      }
      if (!isCurrent() && !foregroundWrite) return cancelled
      if (!pushResult.updatedAt) throw new Error('Cloud write did not return updated_at')

      let acknowledgment: Awaited<ReturnType<BackgroundSyncAdapter['acknowledge']>> = 'missing'
      if (stagedChangeId) {
        acknowledgment = foregroundWrite
          ? await background.acknowledge(activeConfig, stagedChangeId, pushResult.updatedAt, true)
          : await background.acknowledge(activeConfig, stagedChangeId, pushResult.updatedAt)
      }
      if (!isCurrent()) {
        if (acknowledgment === 'acknowledged' || acknowledgment === 'newer-pending') {
          broadcast({ type: 'sync-updated', updatedAt: pushResult.updatedAt })
        }
        return cancelled
      }
      if (foregroundWrite && stagedChangeId && acknowledgment === 'missing') return cancelled
      if (acknowledgment === 'mismatch') {
        updateSnapshot({
          syncStatus: 'connected',
          syncError: i18n.t('sync.conflict'),
          hasPendingLocalChanges: true,
          backgroundSyncStatus: 'conflict',
        })
        return {
          outcome: 'conflict',
          command: { ok: false, error: i18n.t('sync.conflict') },
          stagedChangeId,
        }
      }

      acknowledgeLocalOperationsThrough(captured.operationVersion, capturedLocalVersion)
      if (stagedChangeId && backgroundQueue.forgetChange(stagedChangeId)) {
        void background.clearResult(activeConfig, stagedChangeId).catch(() => undefined)
      }
      const hasQueuedChange = acknowledgment === 'newer-pending'
      if (capturedLocalVersion === localChangeVersion && !hasQueuedChange) {
        updateSnapshot({ hasPendingLocalChanges: false })
      } else {
        updateSnapshot({ hasPendingLocalChanges: true })
        if (!hasQueuedChange) {
          void enqueueIntent({
            kind: 'push',
            forcePull: false,
            skipFirstImport: false,
          })
        }
      }
      saveSuccessfulSync(activeConfig, pushResult.updatedAt)
      updateSnapshot({
        backgroundSyncStatus:
          writeCapability === 'legacy'
            ? 'upgrade-required'
            : hasQueuedChange
              ? 'pending'
              : registrationStatus(),
      })
      broadcast({ type: 'sync-updated', updatedAt: pushResult.updatedAt })
      return { outcome: 'applied', command: { ok: true } }
    } catch (error) {
      if (stagedChangeId) {
        await background.settleAttempt?.(activeConfig, stagedChangeId, 'uncertain').catch(() => {})
      }
      if (!isCurrent()) return cancelled
      if (
        writeCapability === 'legacy' &&
        error instanceof SyncError &&
        ['42883', 'PGRST202'].includes(error.code)
      ) {
        writeCapability = 'unavailable'
        updateSnapshot({
          syncStatus: 'connected',
          syncError: null,
          hasPendingLocalChanges: true,
          backgroundSyncStatus: 'upgrade-required',
          requiresDatabaseUpgrade: true,
        })
        return {
          outcome: 'applied',
          command: { ok: false, error: i18n.t('cloud.backgroundSync.upgradeRequired') },
        }
      }
      fail(error, 'push')
      return {
        outcome: 'applied',
        command: { ok: false, error: remote.classifyError(error) },
      }
    }
  }

  const applyRemoteData = async (data: ChecklistData) => {
    clearTimer(pushTimer)
    pushTimer = null
    const applying = syncPort.applyRemoteSnapshot(structuredClone(data))
    const echoData = syncPort.captureSnapshot().data
    pendingRemoteEcho = echoData
    try {
      const result = await applying
      if (result.outcome === 'ignored' && pendingRemoteEcho === echoData) {
        pendingRemoteEcho = null
      }
      return result
    } catch (error) {
      if (pendingRemoteEcho === echoData) pendingRemoteEcho = null
      throw error
    }
  }

  const performPull = async (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    force: boolean,
    skipFirstImport: boolean,
    replayQueued?: SyncIntent['replayQueued'],
  ): Promise<PullResult> => {
    const activeSessionVersion = sessionVersion
    const isInitialPull = startupPhase === 'pull'
    const isCurrent = () =>
      isCurrentConfig(activeConfig, activeConfigVersion) &&
      activeSessionVersion === sessionVersion &&
      !disconnecting &&
      !configTransitioning
    if (!force && snapshot.hasPendingLocalChanges) {
      return { succeeded: true, imported: false, merged: false }
    }

    let confirmedBackgroundWrite = false
    let replayedQueue = false
    const pullWithReceipts = async () => {
      const result = await remote.pull(activeConfig)
      if (isCurrent()) {
        const reconciled = await backgroundQueue.reconcilePull(activeConfig, result, isCurrent)
        confirmedBackgroundWrite ||= reconciled === true
      }
      return result
    }

    try {
      let result = await pullWithReceipts()
      if (!isCurrent() || recoverySnapshotThrough !== null) {
        return { succeeded: false, imported: false, merged: false }
      }
      if (result && backgroundQueue.isOlderThanApplied(activeConfig, result.updatedAt)) {
        result = await pullWithReceipts()
        if (!isCurrent() || recoverySnapshotThrough !== null)
          return { succeeded: false, imported: false, merged: false }
        if (result && backgroundQueue.isOlderThanApplied(activeConfig, result.updatedAt)) {
          throw new Error('Cloud pull predates the confirmed background sync result')
        }
      }
      if (backgroundQueue.hasUnresolvedAttempt(activeConfig)) {
        if (isInitialPull) startupPhase = 'ready'
        reportSyncConflict()
        return { succeeded: false, imported: false, merged: false }
      }
      if (isInitialPull || replayQueued) {
        const drain = () =>
          backgroundQueue.replayQueued(
            activeConfig,
            result,
            isCurrent,
            (data, expectedUpdatedAt) => {
              const signal = globalThis.AbortSignal?.timeout?.(CLOUD_SYNC_REQUEST_TIMEOUT)
              return remote.push(activeConfig, toOrderedData(data), {
                expectedUpdatedAt,
                ...(signal && { signal }),
              })
            },
            (updatedAt) => broadcast({ type: 'sync-updated', updatedAt }),
            replayQueued,
          )
        let replayed = await drain()
        if (replayed?.status === 'stale' && isCurrent()) {
          result = await pullWithReceipts()
          if (isCurrent()) replayed = await drain()
        }
        if (!isCurrent() || replayed?.status === 'recovery' || recoverySnapshotThrough !== null)
          return { succeeded: false, imported: false, merged: false }
        if (replayed?.status === 'conflict' || replayed?.status === 'stale') {
          if (isInitialPull) startupPhase = 'ready'
          reportSyncConflict(replayed.status === 'conflict' ? replayed.retry : undefined)
          return { succeeded: false, imported: false, merged: false }
        }
        if (replayed?.status === 'error') {
          if (isInitialPull) startupPhase = 'ready'
          updateSnapshot({
            syncStatus: 'connected',
            hasPendingLocalChanges: true,
            backgroundSyncStatus: 'error',
          })
          return {
            succeeded: replayQueued !== 'resume' && typeof replayQueued !== 'object',
            imported: true,
            merged: false,
          }
        }
        if (replayed?.settled) {
          result = replayed.remote
          replayedQueue = true
          confirmedBackgroundWrite = true
          updateSnapshot({
            hasPendingLocalChanges: hasPendingLocalOperations(),
            backgroundSyncStatus: registrationStatus(),
            retryQueuedOrder: undefined,
          })
        }
      }
      if (!result) {
        if (isInitialPull) startupPhase = 'ready'
        updateSnapshot({ syncStatus: 'connected', syncError: null })
        terminalError = false
        resetRetries()
        return { succeeded: true, imported: false, merged: false }
      }

      let imported = false
      let merged = false
      let skippedOperations = 0
      const resumeAtCurrentCursor =
        (replayedQueue || (isInitialPull && canResumeLocalOperations())) &&
        lastSeenTime !== null &&
        compareSyncTimestamps(result.updatedAt, lastSeenTime) === 0
      if (
        (confirmedBackgroundWrite && isInitialPull) ||
        (replayedQueue && lastSeenTime === null) ||
        resumeAtCurrentCursor ||
        shouldImportRemote(result.updatedAt, lastSeenTime, skipFirstImport)
      ) {
        const applied = await applyRemoteData(result.data)
        if (!isCurrent()) {
          return { succeeded: false, imported: false, merged: false }
        }
        imported = applied.outcome !== 'ignored'
        merged = applied.outcome === 'merged'
        skippedOperations = applied.skippedOperations
        if (imported) updateSnapshot({ hasPendingLocalChanges: merged })
      }

      if (isInitialPull && isCurrent()) startupPhase = 'ready'
      saveSuccessfulSync(
        activeConfig,
        !lastSeenTime || compareSyncTimestamps(result.updatedAt, lastSeenTime) > 0
          ? result.updatedAt
          : lastSeenTime,
      )
      return {
        succeeded: true,
        imported,
        merged,
        remoteData: result.data,
        remoteUpdatedAt: result.updatedAt,
        skippedOperations,
        confirmedBackgroundWrite,
      }
    } catch (error) {
      if (!isCurrent()) {
        return { succeeded: false, imported: false, merged: false }
      }
      fail(error, 'pull')
      return { succeeded: false, imported: false, merged: false }
    }
  }

  const canSkipEqualRemoteSnapshot = (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    remoteData: ChecklistData,
  ) =>
    isCurrentConfig(activeConfig, activeConfigVersion) &&
    !disconnecting &&
    !configTransitioning &&
    !writeCapabilityProbe &&
    writeCapability === 'supported' &&
    !shouldPreserveBackgroundState() &&
    !hasPendingLocalOperations() &&
    JSON.stringify(toOrderedData(remoteData)) ===
      JSON.stringify(toOrderedData(syncPort.captureSnapshot().data))
  const canSkipUnchangedPush = (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    remoteData: ChecklistData,
  ) =>
    !snapshot.hasPendingLocalChanges &&
    canSkipEqualRemoteSnapshot(activeConfig, activeConfigVersion, remoteData)

  const policy = createCloudSyncPolicy({
    getConfig: () => (config ? { config, version: configVersion } : null),
    getSessionVersion: () => sessionVersion,
    getSyncError: () => snapshot.syncError,
    getFailureMessage: () => i18n.t('sync.failed'),
    markSyncStarted: () => updateSnapshot({ syncStatus: 'syncing' }),
    onMissingConfiguration: () => updateSnapshot({ syncStatus: 'disconnected' }),
    hasPendingLocalOperations,
    onStalePushSkipped: () => updateSnapshot({ hasPendingLocalChanges: false }),
    canSkipUnchangedPush,
    canSkipConflictRetry: canSkipEqualRemoteSnapshot,
    acknowledgeConflict: async (
      activeConfig,
      activeConfigVersion,
      changeId,
      updatedAt,
      isCurrent,
    ) => {
      if (
        !isCurrent() ||
        !isCurrentConfig(activeConfig, activeConfigVersion) ||
        disconnecting ||
        configTransitioning ||
        shouldPreserveBackgroundState()
      ) {
        return false
      }
      try {
        const result = await background.acknowledge(activeConfig, changeId, updatedAt)
        if (
          !isCurrent() ||
          !isCurrentConfig(activeConfig, activeConfigVersion) ||
          disconnecting ||
          configTransitioning
        ) {
          return false
        }
        if (result !== 'acknowledged' && result !== 'missing') return false
        const stored = await background.load()
        const matchingAppliedResult =
          stored.lastResult?.status === 'applied' &&
          stored.lastResult.changeId === changeId &&
          matchesBackgroundSyncTarget(stored.lastResult, {
            supabaseUrl: resolveSupabaseUrl(activeConfig.projectId),
            publishableKey: activeConfig.anonKey,
          })
        if (
          !isCurrent() ||
          !isCurrentConfig(activeConfig, activeConfigVersion) ||
          disconnecting ||
          configTransitioning ||
          stored.pending !== null ||
          (stored.lastResult !== null && !matchingAppliedResult)
        ) {
          return false
        }
        const appliedUpdatedAt = matchingAppliedResult ? stored.lastResult?.updatedAt : null
        if (matchingAppliedResult && !(await background.clearResult(activeConfig, changeId))) {
          return false
        }
        const settled = await background.load()
        if (
          !isCurrent() ||
          !isCurrentConfig(activeConfig, activeConfigVersion) ||
          disconnecting ||
          configTransitioning ||
          settled.pending !== null ||
          settled.lastResult !== null
        ) {
          return false
        }
        const latestUpdatedAt = [lastSeenTime, updatedAt, appliedUpdatedAt].reduce<string | null>(
          (latest, candidate) => {
            if (!candidate) return latest
            return !latest || compareSyncTimestamps(candidate, latest) > 0 ? candidate : latest
          },
          null,
        )
        if (latestUpdatedAt && latestUpdatedAt !== lastSeenTime) {
          saveSuccessfulSync(activeConfig, latestUpdatedAt)
        }
        updateSnapshot({ backgroundSyncStatus: registrationStatus() })
        return true
      } catch {
        return false
      }
    },
    performPush: (activeConfig, activeConfigVersion, allowSnapshotWrite) => {
      const activeSessionVersion = sessionVersion
      const push = () =>
        performPush(activeConfig, activeConfigVersion, activeSessionVersion, allowSnapshotWrite)
      return writeCapability === 'supported' &&
        (background.prepareQueuedWrite || backgroundRegistration === 'ready')
        ? withBackgroundSyncLock('exclusive', push)
        : push()
    },
    performPull,
    onRepeatedConflict: reportSyncConflict,
  })
  const queue = createCloudSyncIntentQueue((intent) => {
    if (startupPhase !== 'pull') return policy.execute(intent)
    const kind = intent.kind === 'sync' || canResumeLocalOperations() ? 'sync' : 'pull'
    return policy.execute({ ...intent, kind, forcePull: true })
  })
  const enqueue = (intent: SyncIntent): Promise<CloudSynchronizationCommandResult> => {
    if (disconnecting || configTransitioning || recoveryPendingId !== null) {
      return Promise.resolve({
        ok: false,
        error:
          recoveryPendingId !== null ? i18n.t('cloud.recovery.pendingDescription') : 'cancelled',
      })
    }
    return startupPhase === 'restore' ? restoreStoredConfig() : queue.enqueue(intent)
  }
  enqueueIntent = enqueue

  const prepareExternalReplay = () => {
    const activeConfig = config
    if (!activeConfig) return
    const activeConfigVersion = configVersion
    const activeSessionVersion = sessionVersion
    const isCurrent = () =>
      isCurrentSession(activeSessionVersion) &&
      isCurrentConfig(activeConfig, activeConfigVersion) &&
      !disconnecting &&
      !configTransitioning &&
      (recoveryPendingId === null || recoverySnapshotThrough !== null)
    if (!isCurrent()) return
    return backgroundQueue
      .consumeBeforeReplay(activeConfig, isCurrent)
      ?.then((confirmed) => {
        if (confirmed && isCurrent() && recoveryPendingId === null) {
          void enqueue({ kind: 'pull', forcePull: true, skipFirstImport: false })
        }
      })
      .catch(() => undefined)
  }

  const enqueueRecoveryPersistence = <T>(operation: () => Promise<T>): Promise<T> => {
    const task = recoveryPersistencePromise.then(operation)
    recoveryPersistencePromise = task.then(
      () => undefined,
      () => undefined,
    )
    return task
  }

  const writeRecoverySnapshot = async (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    expectedUpdatedAt: string | null,
    captured = syncPort.captureSnapshot(),
  ): Promise<void> => {
    if (activeConfigVersion !== configVersion || config !== activeConfig || !recoveryPendingId)
      return

    const expectedChangeId = recoveryPendingId
    const replacementId = await background.replacePending(activeConfig, expectedChangeId, {
      data: captured.data,
      expectedUpdatedAt,
      operationVersion: captured.operationVersion,
    })
    if (!replacementId) throw new Error('RECOVERY_PENDING_MISMATCH')
    if (
      activeConfigVersion === configVersion &&
      config === activeConfig &&
      recoveryPendingId === expectedChangeId
    ) {
      recoveryPendingId = replacementId
      backgroundQueue.trackRecoveryChange(replacementId)
    }
  }

  const finishRecoveryWrite = (
    activeConfig: SupabaseConfig,
    activeConfigVersion: number,
    actionVersion: number,
    activeSessionVersion: number,
    capturedLocalVersion: number,
    capturedOperationVersion: number,
    updatedAt: string,
  ): Promise<CloudSynchronizationCommandResult> =>
    enqueueRecoveryPersistence(async () => {
      const isCurrentAction = () =>
        isCurrentRecoveryAction(
          actionVersion,
          activeConfig,
          activeConfigVersion,
          activeSessionVersion,
        )
      if (!isCurrentAction()) {
        return { ok: false, error: 'cancelled' }
      }

      if (capturedLocalVersion !== localChangeVersion) {
        try {
          await writeRecoverySnapshot(activeConfig, activeConfigVersion, updatedAt)
        } catch (error) {
          if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
          if (isRecoveryQueueMismatch(error)) {
            markRecoveryConflict()
            return { ok: false, error: i18n.t('sync.conflict') }
          }
          throw error
        }
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        saveSuccessfulSync(activeConfig, updatedAt)
        updateSnapshot({
          hasPendingLocalChanges: true,
          recoveryStatus: 'pending',
          recoveryRemoteUpdatedAt: null,
          backgroundSyncStatus: backgroundStatusForWriteCapability(),
        })
        broadcast({ type: 'sync-updated', updatedAt })
        return { ok: true }
      }

      const pendingId = recoveryPendingId
      const acknowledgment = pendingId
        ? await background.acknowledge(activeConfig, pendingId, updatedAt)
        : 'missing'
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
      const hasLocalChange = capturedLocalVersion !== localChangeVersion
      if (hasLocalChange) {
        try {
          await writeRecoverySnapshot(activeConfig, activeConfigVersion, updatedAt)
        } catch (error) {
          if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
          if (isRecoveryQueueMismatch(error)) {
            markRecoveryConflict()
            return { ok: false, error: i18n.t('sync.conflict') }
          }
          throw error
        }
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        acknowledgeLocalOperationsThrough(capturedOperationVersion, capturedLocalVersion)
        saveSuccessfulSync(activeConfig, updatedAt)
        updateSnapshot({
          hasPendingLocalChanges: true,
          recoveryStatus: 'pending',
          recoveryRemoteUpdatedAt: null,
          backgroundSyncStatus: backgroundStatusForWriteCapability(),
        })
        broadcast({ type: 'sync-updated', updatedAt })
        return { ok: true }
      }

      if (acknowledgment !== 'acknowledged') {
        markRecoveryConflict()
        return { ok: false, error: i18n.t('sync.conflict') }
      }

      acknowledgeLocalOperationsThrough(capturedOperationVersion, capturedLocalVersion)
      recoveryPendingId = null
      recoverySnapshotThrough = null
      preservedBackgroundState = 'none'
      saveSuccessfulSync(activeConfig, updatedAt)
      updateSnapshot({
        hasPendingLocalChanges: false,
        recoveryStatus: 'none',
        recoveryRemoteUpdatedAt: null,
        backgroundSyncStatus: registrationStatus(),
      })
      if (started && isCurrentAction()) {
        lifecycle.startRemoteSubscription()
        lifecycle.startPeriodicPull()
      }
      broadcast({ type: 'sync-updated', updatedAt })
      return { ok: true }
    })

  const runRecoveryWrite = async (
    expectedUpdatedAt: string | null,
    confirmedConflictAt?: string | null,
  ): Promise<CloudSynchronizationCommandResult> => {
    const activeConfig = config
    const activeConfigVersion = configVersion
    const activeSessionVersion = sessionVersion
    const initialPendingId = recoveryPendingId
    if (!started || !activeConfig || !initialPendingId || configTransitioning || disconnecting) {
      return { ok: false, error: i18n.t('cloud.recovery.pendingDescription') }
    }

    const actionVersion = ++recoveryActionVersion
    const isCurrentAction = () =>
      isCurrentRecoveryAction(
        actionVersion,
        activeConfig,
        activeConfigVersion,
        activeSessionVersion,
      )
    const captured = syncPort.captureSnapshot()
    const capturedLocalVersion = localChangeVersion
    updateSnapshot({ syncStatus: 'syncing', syncError: null })
    try {
      const claim = background.claimRecovery
      if (claim) {
        const recovered = await withBackgroundSyncLock('exclusive', async () => {
          if (!isCurrentAction()) return { ok: false, error: 'cancelled' } as const
          const stored = await background.load([initialPendingId], activeConfig)
          if (!isCurrentAction()) return { ok: false, error: 'cancelled' } as const
          const claimed = await claim(activeConfig, initialPendingId)
          if (!isCurrentAction()) return { ok: false, error: 'cancelled' } as const
          if (!claimed) {
            const target = {
              supabaseUrl: resolveSupabaseUrl(activeConfig.projectId),
              publishableKey: activeConfig.anonKey,
            }
            const receipt = findRecoveryReceipt(stored.appliedResults, initialPendingId, target)
            if (receipt) {
              return {
                ok: true,
                updatedAt: receipt.updatedAt,
                through: receipt.changeId === initialPendingId ? (recoverySnapshotThrough ?? 0) : 0,
              } as const
            }
            if (!stored.pending) return null
            markRecoveryConflict()
            return { ok: false, error: i18n.t('sync.conflict') } as const
          }

          const { pending, lastResult } = claimed
          const changeId = pending.id
          const through = recoveryPendingId === changeId ? (recoverySnapshotThrough ?? 0) : 0
          recoveryPendingId = changeId
          recoverySnapshotThrough = through
          const conflict = matchingRecoveryConflict(pending, lastResult)
          if (conflict && conflict.updatedAt !== confirmedConflictAt) {
            markRecoveryConflict(conflict.updatedAt)
            return { ok: false, error: i18n.t('sync.conflict') } as const
          }
          const signal = globalThis.AbortSignal?.timeout?.(CLOUD_SYNC_REQUEST_TIMEOUT)
          const result = await remote.push(activeConfig, toOrderedData(pending.data), {
            expectedUpdatedAt: conflict ? conflict.updatedAt : pending.expectedUpdatedAt,
            ...(signal && { signal }),
          })
          if (result.outcome === 'conflict') {
            const recorded = await background.recordConflict(
              activeConfig,
              changeId,
              result.updatedAt,
            )
            if (isCurrentAction()) markRecoveryConflict(recorded ? result.updatedAt : undefined)
            return { ok: false, error: i18n.t('sync.conflict') } as const
          }
          if (!result.updatedAt) throw new Error('Cloud write did not return updated_at')
          const acknowledgment = await background.acknowledge(
            activeConfig,
            changeId,
            result.updatedAt,
            'recovery',
          )
          if (acknowledgment !== 'acknowledged') {
            if (isCurrentAction()) markRecoveryConflict()
            return { ok: false, error: i18n.t('sync.conflict') } as const
          }
          broadcast({ type: 'sync-updated', updatedAt: result.updatedAt })
          return { ok: true, updatedAt: result.updatedAt, through } as const
        })
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        if (recovered) {
          if (!recovered.ok) return recovered

          let persistenceTail: Promise<void>
          do {
            persistenceTail = recoveryPersistencePromise
            await persistenceTail
            if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
          } while (persistenceTail !== recoveryPersistencePromise)
          if (recovered.through) acknowledgeLocalOperationsThrough(recovered.through)
          backgroundQueue.rememberApplied(activeConfig, recovered.updatedAt)
          recoveryPendingId = null
          recoverySnapshotThrough = null
          preservedBackgroundState = 'none'
          updateSnapshot({
            recoveryStatus: 'none',
            recoveryRemoteUpdatedAt: null,
            hasPendingLocalChanges: hasPendingLocalOperations(),
            backgroundSyncStatus: registrationStatus(),
          })
          lifecycle.startRemoteSubscription()
          lifecycle.startPeriodicPull()
          return await enqueue({
            kind: 'pull',
            forcePull: true,
            skipFirstImport: false,
            replayQueued: 'resume',
          })
        }
        recoverySnapshotThrough = null
      }
      const pendingId = initialPendingId
      const stored = await background.load()
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
      const pending = stored.pending
      if (!pending) {
        const pullResult = await performPull(activeConfig, activeConfigVersion, true, false)
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        if (!pullResult.succeeded) {
          markRecoveryConflict(undefined, true)
          return { ok: false, error: snapshot.syncError ?? i18n.t('sync.conflict') }
        }

        await recoveryPersistencePromise
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        if (capturedLocalVersion !== localChangeVersion) {
          markRecoveryConflict()
          return { ok: false, error: i18n.t('sync.conflict') }
        }

        const refreshed = await background.load()
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        if (refreshed.pending || capturedLocalVersion !== localChangeVersion) {
          markRecoveryConflict()
          return { ok: false, error: i18n.t('sync.conflict') }
        }

        const hasPendingOperations = syncPort.captureSnapshot().operations.length > 0
        recoveryPendingId = null
        preservedBackgroundState = 'none'
        updateSnapshot({
          syncStatus: 'connected',
          syncError: null,
          recoveryStatus: 'none',
          recoveryRemoteUpdatedAt: null,
          backgroundSyncStatus: registrationStatus(),
        })
        lifecycle.startRemoteSubscription()
        lifecycle.startPeriodicPull()
        if (hasPendingOperations) {
          return await enqueue({
            kind: 'sync',
            forcePull: false,
            skipFirstImport: false,
            skipUnchangedPush: false,
          })
        }
        return { ok: true }
      }
      if (
        pending.manualRecovery ||
        pending.id !== pendingId ||
        !matchesBackgroundSyncTarget(pending, {
          supabaseUrl: resolveSupabaseUrl(activeConfig.projectId),
          publishableKey: activeConfig.anonKey,
        }) ||
        !Array.isArray(pending.operations) ||
        pending.operations.length !== 0
      ) {
        markRecoveryConflict()
        return { ok: false, error: i18n.t('sync.conflict') }
      }

      const claimedId = await enqueueRecoveryPersistence(() =>
        background.replacePending(activeConfig, pendingId, {
          data: captured.data,
          expectedUpdatedAt,
          operationVersion: captured.operationVersion,
        }),
      )
      if (
        claimedId &&
        isCurrentConfig(activeConfig, activeConfigVersion) &&
        recoveryPendingId === pendingId
      ) {
        recoveryPendingId = claimedId
        backgroundQueue.trackRecoveryChange(claimedId)
      }
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
      if (!claimedId) {
        markRecoveryConflict()
        return { ok: false, error: i18n.t('sync.conflict') }
      }

      const result = await remote.push(activeConfig, toOrderedData(captured.data), {
        expectedUpdatedAt,
      })
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }

      await recoveryPersistencePromise
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
      if (result.outcome === 'conflict') {
        const currentPendingId = recoveryPendingId
        const recorded = currentPendingId
          ? await enqueueRecoveryPersistence(() =>
              background.recordConflict(activeConfig, currentPendingId, result.updatedAt),
            )
          : false
        if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
        markRecoveryConflict(recorded ? result.updatedAt : undefined)
        return { ok: false, error: i18n.t('sync.conflict') }
      }
      if (!result.updatedAt) throw new Error('Cloud write did not return updated_at')
      return await finishRecoveryWrite(
        activeConfig,
        activeConfigVersion,
        actionVersion,
        activeSessionVersion,
        capturedLocalVersion,
        captured.operationVersion,
        result.updatedAt,
      )
    } catch (error) {
      if (!isCurrentAction()) return { ok: false, error: 'cancelled' }
      if (isRecoveryQueueMismatch(error)) {
        markRecoveryConflict()
        return { ok: false, error: i18n.t('sync.conflict') }
      }
      const message = remote.classifyError(error)
      updateSnapshot({ syncStatus: 'error', syncError: message })
      return { ok: false, error: message }
    }
  }
  const lifecycle = createCloudSyncLifecycle({
    runtime,
    remote,
    background,
    getConfig: () => config,
    getSessionVersion: () => sessionVersion,
    isStarted: () => started,
    isTerminalError: () => terminalError,
    shouldProbeWriteCapability: () => writeCapability !== 'supported',
    canReplayQueued: () =>
      writeCapability === 'supported' && Boolean(background.prepareQueuedWrite),
    hasPendingLocalChanges: () => snapshot.hasPendingLocalChanges,
    isRecoveryActive: () => recoveryPendingId !== null,
    onConfigChange: () => handleExternalConfigChange(),
    refreshWriteCapability,
    hydrateBackgroundState: (activeConfig, isCurrent) => {
      const canHydrate = () =>
        isCurrent?.() !== false &&
        startupPhase !== 'restore' &&
        !configTransitioning &&
        !disconnecting
      return canHydrate()
        ? backgroundQueue.hydrate(activeConfig, canHydrate, 'worker-result')
        : Promise.resolve(null)
    },
    enqueue,
  })

  const schedulePush = (operationVersion = pendingLocalOperationVersion) => {
    if (operationVersion === null) return
    lastScheduledOperationVersion = Math.max(lastScheduledOperationVersion, operationVersion)
    clearTimer(pushTimer)
    pushTimer = runtime.setTimeout(() => {
      pushTimer = null
      void enqueue({ kind: 'push', forcePull: false, skipFirstImport: false })
    }, MS.PUSH_DEBOUNCE)
  }

  const validateStoredConfig = async (): Promise<CloudSynchronizationCommandResult> => {
    const cancelled = { ok: false, error: 'cancelled' } as const
    if (!config || configTransitioning || disconnecting) return cancelled
    const activeConfig = config
    const activeConfigVersion = configVersion
    const activeSessionVersion = sessionVersion
    const activeTransitionVersion = configTransitionVersion
    const isCurrentValidation = () =>
      isCurrentConfig(activeConfig, activeConfigVersion) &&
      isCurrentSession(activeSessionVersion) &&
      activeTransitionVersion === configTransitionVersion &&
      !configTransitioning &&
      !disconnecting
    await recoveryPersistencePromise
    if (!isCurrentValidation()) return cancelled
    const validation = await remote.validate(activeConfig.projectId, activeConfig.anonKey)
    if (!isCurrentValidation()) return cancelled
    if (!validation.ok) {
      const error = validationMessage(validation)
      terminalError = validation.reason !== 'network'
      updateSnapshot({ syncStatus: 'error', syncError: error })
      if (!terminalError) fail(new Error(error), 'pull')
      return { ok: false, error }
    }
    terminalError = false
    await refreshWriteCapability(activeConfig)
    if (!isCurrentValidation()) return cancelled
    const backgroundIntent = await backgroundQueue.hydrate(activeConfig, isCurrentValidation)
    if (!isCurrentValidation()) return cancelled
    if (writeCapability !== 'supported')
      updateSnapshot({ backgroundSyncStatus: backgroundStatusForWriteCapability() })
    if (!isCurrentValidation()) return cancelled
    if (recoveryPendingId !== null) {
      startupPhase = 'ready'
      updateSnapshot({ syncStatus: 'connected', syncError: null })
      return { ok: true }
    }
    const shouldSync = backgroundIntent === 'sync' || canResumeLocalOperations()
    startupPhase = 'pull'
    lifecycle.startRemoteSubscription()
    lifecycle.startPeriodicPull()
    return enqueue({
      kind: shouldSync ? 'sync' : 'pull',
      forcePull: true,
      skipFirstImport: false,
      ...(shouldSync ? { skipUnchangedPush: false } : {}),
    })
  }

  const restoreStoredConfig = () => {
    if (storedConfigValidation) return storedConfigValidation
    clearTimer(validationTimer)
    validationTimer = null
    const validation = validateStoredConfig().finally(() => {
      if (storedConfigValidation === validation) storedConfigValidation = null
    })
    storedConfigValidation = validation
    return validation
  }

  const broadcast = (event: CloudSyncRuntimeEvent) => {
    try {
      runtime.broadcast(event)
    } catch {
      return
    }
  }

  const beginConfigTransition = () => {
    configTransitioning = true
    updateSnapshot({ retryQueuedOrder: undefined })
    storedConfigValidation = null
    const transitionVersion = ++configTransitionVersion
    recoveryActionVersion += 1
    queue.clearPending()
    lifecycle.stopRemoteSubscription()
    lifecycle.stopPeriodicPull()
    clearTimer(pushTimer)
    clearTimer(retryTimer)
    clearTimer(validationTimer)
    pushTimer = null
    retryTimer = null
    validationTimer = null
    resetRetries()
    return transitionVersion
  }

  const isCurrentConfigTransition = (transitionVersion: number) =>
    configTransitioning && transitionVersion === configTransitionVersion

  const finishConfigTransition = (transitionVersion: number) => {
    if (isCurrentConfigTransition(transitionVersion)) configTransitioning = false
  }

  const applyConfig = async (
    nextConfig: SupabaseConfig,
    shouldBroadcast: boolean,
    requestVersion?: number,
  ): Promise<CloudSynchronizationCommandResult> => {
    if (requestVersion !== undefined && requestVersion !== configureRequestVersion) {
      return { ok: false, error: 'cancelled' }
    }
    const transitionVersion = beginConfigTransition()
    const isCurrentTransition = () =>
      isCurrentConfigTransition(transitionVersion) &&
      (requestVersion === undefined || requestVersion === configureRequestVersion)
    const cancelTransition = () => {
      finishConfigTransition(transitionVersion)
      return { ok: false, error: 'cancelled' } as const
    }
    await recoveryPersistencePromise
    if (!isCurrentTransition()) return cancelTransition()

    disconnecting = false
    configVersion += 1
    const previousConfig = config
    config = nextConfig
    writeCapabilityProbe = null
    writeCapability = 'unknown'
    metadata.saveConfig(config)
    remote.reset()
    const sameConfiguredProject =
      previousConfig !== null && isSameSupabaseProject(previousConfig.projectId, config.projectId)
    if (!sameConfiguredProject) {
      lastSeenTime = null
      metadata.saveCursor({
        projectId: config.projectId,
        lastSeenAt: null,
        lastSuccessfulSyncAt: null,
      })
      updateSnapshot({ lastSyncTime: null })
    } else {
      metadata.saveCursor({
        projectId: config.projectId,
        lastSeenAt: lastSeenTime,
        lastSuccessfulSyncAt: snapshot.lastSyncTime,
      })
    }
    terminalError = false
    if (shouldBroadcast) broadcast({ type: 'config-changed' })
    const supportsConditionalWrite = await refreshWriteCapability(config)
    if (!isCurrentTransition() || config !== nextConfig) {
      return cancelTransition()
    }
    await backgroundQueue.hydrate(config, isCurrentTransition)
    if (!isCurrentTransition() || config !== nextConfig) {
      return cancelTransition()
    }
    startupPhase = recoveryPendingId === null ? 'pull' : 'ready'
    updateSnapshot({
      isConfigured: true,
      syncStatus: 'syncing',
      syncError: null,
      backgroundSyncStatus: supportsConditionalWrite
        ? snapshot.backgroundSyncStatus
        : backgroundStatusForWriteCapability(),
    })
    finishConfigTransition(transitionVersion)
    if (recoveryPendingId !== null) {
      updateSnapshot({ syncStatus: 'connected', syncError: null })
      return { ok: true }
    }
    if (started) {
      lifecycle.startRemoteSubscription()
      lifecycle.startPeriodicPull()
    }
    return enqueue({
      kind: 'sync',
      forcePull: true,
      skipFirstImport: !shouldImportInitialRemoteData(currentData),
      skipUnchangedPush: false,
    })
  }

  const disconnectInternal = (
    shouldBroadcast: boolean,
    options: { clearBackgroundQueue?: boolean } = {},
  ) => {
    const disconnectedConfig = config
    disconnecting = false
    startupPhase = 'ready'
    configVersion += 1
    config = null
    queue.clearPending()
    terminalError = false
    writeCapability = 'unknown'
    writeCapabilityProbe = null
    preservedBackgroundState = 'none'
    recoveryPendingId = null
    recoverySnapshotThrough = null
    recoveryActionVersion += 1
    lastSeenTime = null
    clearTimer(pushTimer)
    clearTimer(retryTimer)
    clearTimer(validationTimer)
    pushTimer = null
    retryTimer = null
    validationTimer = null
    resetRetries()
    lifecycle.stopRemoteSubscription()
    lifecycle.stopPeriodicPull()
    if (options.clearBackgroundQueue !== false && disconnectedConfig) {
      void background.clear(disconnectedConfig).catch(() => undefined)
    }
    remote.reset()
    updateSnapshot({
      isConfigured: false,
      syncStatus: 'disconnected',
      lastSyncTime: null,
      syncError: null,
      hasPendingLocalChanges: false,
      backgroundSyncStatus: 'inactive',
      requiresDatabaseUpgrade: false,
      recoveryStatus: 'none',
      recoveryRemoteUpdatedAt: null,
    })
    if (shouldBroadcast) broadcast({ type: 'config-changed' })
  }

  handleExternalConfigChange = () => {
    const storedConfig = metadata.loadConfig()
    const sameConfig =
      config?.projectId === storedConfig?.projectId && config?.anonKey === storedConfig?.anonKey
    if (sameConfig) return
    configureRequestVersion += 1
    if (storedConfig) {
      void applyConfig(storedConfig, false)
    } else {
      const transitionVersion = beginConfigTransition()
      const disconnectedConfig = config
      void (async () => {
        await recoveryPersistencePromise
        if (!isCurrentConfigTransition(transitionVersion)) return
        if (disconnectedConfig) {
          await background.clear(disconnectedConfig).catch(() => undefined)
        }
        if (!isCurrentConfigTransition(transitionVersion)) return
        const latestConfig = metadata.loadConfig()
        if (latestConfig) {
          configureRequestVersion += 1
          void applyConfig(latestConfig, false)
          return
        }
        disconnectInternal(false, { clearBackgroundQueue: false })
        finishConfigTransition(transitionVersion)
      })()
    }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    start: () => {
      if (started) return
      started = true
      sessionVersion += 1
      startupPhase = config ? 'restore' : 'ready'
      unsubscribeExternalReplay = syncPort.onBeforeExternalReplay(prepareExternalReplay)
      lifecycle.connectRuntime()
      if (config) {
        updateSnapshot({ isConfigured: true, syncStatus: 'connecting' })
        validationTimer = runtime.setTimeout(() => {
          void restoreStoredConfig()
        }, 0)
      }
    },
    stop: () => {
      started = false
      sessionVersion += 1
      startupPhase = 'ready'
      storedConfigValidation = null
      configureRequestVersion += 1
      recoveryActionVersion += 1
      configTransitionVersion += 1
      configTransitioning = false
      queue.clearPending()
      clearTimer(pushTimer)
      clearTimer(retryTimer)
      clearTimer(validationTimer)
      pushTimer = null
      retryTimer = null
      validationTimer = null
      unsubscribeExternalReplay?.()
      unsubscribeExternalReplay = null
      lifecycle.disconnectRuntime()
    },
    updateLocalData: (data, pendingOperationVersion) => {
      const currentOperationVersion = syncPort.captureSnapshot().operationVersion
      const resolvedPendingOperationVersion =
        pendingOperationVersion === undefined
          ? dataInitialized
            ? Math.max(
                implicitOperationVersion,
                pendingLocalOperationVersion ?? 0,
                lastAcknowledgedOperationVersion,
                currentOperationVersion,
              ) + 1
            : null
          : pendingOperationVersion
      if (resolvedPendingOperationVersion !== null) {
        implicitOperationVersion = Math.max(
          implicitOperationVersion,
          resolvedPendingOperationVersion,
        )
      }
      pendingLocalOperationVersionIsSynthetic =
        pendingOperationVersion === undefined && resolvedPendingOperationVersion !== null
      const hasNewLocalOperation =
        resolvedPendingOperationVersion !== null &&
        resolvedPendingOperationVersion >
          Math.max(lastScheduledOperationVersion, lastAcknowledgedOperationVersion)
      pendingLocalOperationVersion = resolvedPendingOperationVersion
      currentData = data
      if (!dataInitialized) {
        dataInitialized = true
        return
      }
      if (data === pendingRemoteEcho) {
        pendingRemoteEcho = null
        return
      }
      pendingRemoteEcho = null
      if (resolvedPendingOperationVersion === null && recoveryPendingId === null) return
      if (recoveryPendingId !== null) {
        const activeConfig = config
        if (
          !started ||
          !activeConfig ||
          !hasNewLocalOperation ||
          disconnecting ||
          configTransitioning
        )
          return
        localChangeVersion += 1
        updateSnapshot({ hasPendingLocalChanges: true })
        if (background.claimRecovery)
          lastScheduledOperationVersion = resolvedPendingOperationVersion
        const activeConfigVersion = configVersion
        const activeSessionVersion = sessionVersion
        const captured = syncPort.captureSnapshot()
        const acceptedRecoveryId = recoveryPendingId
        const acceptedRecoveryThrough = recoverySnapshotThrough ?? 0
        const expectedUpdatedAt = lastSeenTime
        const canPersistRecovery = () => isCurrentConfig(activeConfig, activeConfigVersion)
        const canUpdateCurrentSnapshot = () =>
          canPersistRecovery() &&
          isCurrentSession(activeSessionVersion) &&
          !configTransitioning &&
          !disconnecting
        void enqueueRecoveryPersistence(async () => {
          if (!canPersistRecovery()) return
          if (background.claimRecovery) {
            const through = Math.max(
              acceptedRecoveryThrough,
              recoverySnapshotThrough ?? 0,
              lastAcknowledgedOperationVersion,
            )
            const operations = captured.operations.filter(({ version }) => version > through)
            const { changeId, recoveryClaimed } = await backgroundQueue.stage(
              activeConfig,
              { ...captured, operations },
              canUpdateCurrentSnapshot,
              {
                expectedUpdatedAt,
                isCurrentConfig: canPersistRecovery,
                recoveryChangeId: acceptedRecoveryId,
              },
            )
            if (
              !recoveryClaimed ||
              !changeId ||
              !canPersistRecovery() ||
              (recoveryPendingId !== acceptedRecoveryId && recoveryPendingId !== changeId)
            )
              return
            recoveryPendingId = changeId
            recoverySnapshotThrough = captured.operationVersion
            return
          }
          if (recoveryPendingId === null) return
          await writeRecoverySnapshot(activeConfig, activeConfigVersion, lastSeenTime, captured)
          if (snapshot.recoveryStatus === 'conflict' && canUpdateCurrentSnapshot()) {
            updateSnapshot({
              recoveryStatus: 'pending',
              recoveryRemoteUpdatedAt: null,
              backgroundSyncStatus: backgroundStatusForWriteCapability(),
            })
          }
        }).catch((error: unknown) => {
          if (!canUpdateCurrentSnapshot()) return
          if (isRecoveryQueueMismatch(error)) {
            markRecoveryConflict()
            return
          }
          updateSnapshot({ syncStatus: 'error', syncError: remote.classifyError(error) })
        })
        return
      }
      if (!hasNewLocalOperation) return
      localChangeVersion += 1
      updateSnapshot({ hasPendingLocalChanges: true })
      const activeConfig = config
      if (!activeConfig) return
      if (disconnecting || configTransitioning) return
      if (startupPhase !== 'ready') {
        if (startupPhase === 'pull' && !terminalError && snapshot.syncStatus === 'syncing')
          schedulePush(resolvedPendingOperationVersion)
        return
      }
      if (writeCapability === 'supported') {
        const activeConfigVersion = configVersion
        const activeSessionVersion = sessionVersion
        void backgroundQueue.stage(
          activeConfig,
          undefined,
          () =>
            isCurrentConfig(activeConfig, activeConfigVersion) &&
            activeSessionVersion === sessionVersion &&
            !disconnecting &&
            !configTransitioning,
        )
      }
      if (terminalError) return
      if (snapshot.syncStatus === 'connected') {
        schedulePush(resolvedPendingOperationVersion)
      } else if (snapshot.syncStatus === 'syncing') {
        lastScheduledOperationVersion = Math.max(
          lastScheduledOperationVersion,
          resolvedPendingOperationVersion,
        )
        void enqueue({ kind: 'push', forcePull: false, skipFirstImport: false })
      }
    },
    configure: async (projectUrl, anonKey) => {
      if (disconnecting) {
        return { ok: false, error: i18n.t('cloud.disconnectInProgress') }
      }
      const requestVersion = ++configureRequestVersion
      updateSnapshot({
        syncStatus: 'connecting',
        syncError: null,
        backgroundSyncStatus: 'checking',
      })
      const validation = await remote.validate(projectUrl, anonKey)
      if (requestVersion !== configureRequestVersion) {
        return { ok: false, error: 'cancelled' }
      }
      if (!validation.ok) {
        const error = validationMessage(validation)
        updateSnapshot({ isConfigured: false, syncStatus: 'disconnected', syncError: error })
        return { ok: false, error }
      }
      return applyConfig({ projectId: projectUrl, anonKey }, true, requestVersion)
    },
    syncNow: async () => {
      if (disconnecting) {
        return { ok: false, error: i18n.t('cloud.disconnectInProgress') }
      }
      if (recoveryPendingId !== null) {
        return { ok: false, error: i18n.t('cloud.recovery.pendingDescription') }
      }
      const activeConfig = config
      const activeConfigVersion = configVersion
      const activeSessionVersion = sessionVersion
      const isCurrentRequest = () =>
        config === activeConfig &&
        configVersion === activeConfigVersion &&
        sessionVersion === activeSessionVersion &&
        !configTransitioning &&
        !disconnecting
      const hadPendingPush = pushTimer !== null
      clearPushTimer()
      try {
        if (startupPhase === 'restore') {
          const restored = await restoreStoredConfig()
          if (!isCurrentRequest()) return { ok: false, error: 'cancelled' }
          if (!restored.ok) return restored
        }
        if (activeConfig && writeCapability !== 'supported') {
          const supportsConditionalWrite = await refreshWriteCapability(activeConfig)
          if (!isCurrentRequest()) return { ok: false, error: 'cancelled' }
          if (supportsConditionalWrite && startupPhase === 'ready') {
            await backgroundQueue.hydrate(activeConfig, isCurrentRequest)
            if (!isCurrentRequest()) return { ok: false, error: 'cancelled' }
          }
        }
      } catch (error) {
        if (hadPendingPush && isCurrentRequest() && snapshot.syncStatus === 'connected') {
          schedulePush()
        }
        throw error
      }
      if (!isCurrentRequest()) return { ok: false, error: 'cancelled' }
      clearPushTimer()
      const result = await enqueue({
        kind: 'sync',
        forcePull: true,
        skipFirstImport: !shouldImportInitialRemoteData(currentData),
        skipUnchangedPush: true,
        replayQueued: 'manual',
      })
      return isCurrentRequest() ? result : { ok: false, error: 'cancelled' }
    },
    recoverPending: async () => {
      const { recoveryStatus, recoveryRemoteUpdatedAt } = snapshot
      if (recoveryStatus === 'none') {
        return { ok: false, error: i18n.t('cloud.recovery.pendingDescription') }
      }
      if (background.claimRecovery) await recoveryPersistencePromise
      return runRecoveryWrite(
        snapshot.recoveryStatus === 'conflict' ? snapshot.recoveryRemoteUpdatedAt : lastSeenTime,
        recoveryStatus === 'conflict' ? recoveryRemoteUpdatedAt : undefined,
      )
    },
    disconnect: async () => {
      const activeConfig = config
      if (!activeConfig) return { ok: true }
      if (disconnecting) {
        return { ok: false, error: i18n.t('cloud.disconnectInProgress') }
      }

      disconnecting = true
      storedConfigValidation = null
      configureRequestVersion += 1
      recoveryActionVersion += 1
      configTransitionVersion += 1
      configTransitioning = false
      queue.clearPending()
      clearTimer(pushTimer)
      clearTimer(retryTimer)
      clearTimer(validationTimer)
      pushTimer = null
      retryTimer = null
      validationTimer = null
      resetRetries()

      await recoveryPersistencePromise
      if (!disconnecting || config !== activeConfig) return { ok: true }
      configVersion += 1
      const disconnectVersion = configVersion

      const isCurrentDisconnect = () =>
        disconnecting && config === activeConfig && configVersion === disconnectVersion
      const failDisconnect = () => {
        const error = i18n.t('cloud.disconnectFailed')
        disconnecting = false
        updateSnapshot({ syncStatus: 'error', syncError: error })
        if (started && snapshot.hasPendingLocalChanges && !terminalError) schedulePush()
        return { ok: false as const, error }
      }
      const reconcileConfiguration = () => {
        disconnecting = false
        const storedConfig = metadata.loadConfig()
        if (storedConfig) {
          if (
            storedConfig.projectId !== activeConfig.projectId ||
            storedConfig.anonKey !== activeConfig.anonKey
          ) {
            void applyConfig(storedConfig, false)
          }
        } else {
          disconnectInternal(false, {
            clearBackgroundQueue: false,
          })
        }
      }

      try {
        await background.clear(activeConfig)
      } catch {
        if (!isCurrentDisconnect()) return { ok: true }
        return failDisconnect()
      }

      if (!isCurrentDisconnect()) return { ok: true }

      try {
        if (!metadata.clearConfig(activeConfig)) {
          reconcileConfiguration()
          return { ok: true }
        }
      } catch {
        if (!isCurrentDisconnect()) return { ok: true }
        return failDisconnect()
      }

      disconnectInternal(true, {
        clearBackgroundQueue: false,
      })
      return { ok: true }
    },
    clearError: () => updateSnapshot({ syncError: null }),
  }
}

function validationMessage(validation: Exclude<ValidateResult, { ok: true }>): string {
  const messages: Record<Exclude<ValidateResult, { ok: true }>['reason'], string> = {
    network: i18n.t('sync.setupNetwork'),
    auth: i18n.t('sync.invalidKey'),
    table_missing: i18n.t('sync.tableMissing'),
    table_schema: i18n.t('sync.tableSchema'),
    table_permission: i18n.t('sync.permission'),
    unknown: i18n.t('sync.setupUnknown'),
  }
  return messages[validation.reason] ?? i18n.t('sync.setupUnknown')
}

function createBrowserMetadataAdapter(): CloudSynchronizationMetadataAdapter {
  return {
    loadConfig: loadSupabaseConfig,
    saveConfig: saveSupabaseConfig,
    clearConfig: clearSyncConfig,
    loadCursor: loadCloudSyncCursor,
    saveCursor: saveCloudSyncCursor,
  }
}
