import { MS } from '../../shared/platform/timing'
import type { ChecklistData } from '../../shared/data/checklistData'
import { toOrderedData } from '../../shared/data/checklistSerialization'
import type { ChecklistPendingOperation } from '../checklist/checklistContracts'
import {
  matchesReplayedOrder,
  replayChecklistOperations,
} from '../checklist/model/checklistOperationReplay'
import type {
  CloudSynchronizationRemoteAdapter,
  CloudSynchronizationRuntime,
  CloudSynchronizationSnapshot,
  CloudSynchronizationCommandResult,
  CloudSyncRuntimeEvent,
  SupabaseConfig,
} from './cloudSyncContracts'
import {
  findRecoveryReceipt,
  getBackgroundSnapshotDigest,
  withBackgroundSyncLock,
  type BackgroundSyncAdapter,
  type BackgroundSyncRegistrationState,
  type BackgroundSyncStoredState,
} from './backgroundSync'
import {
  compareSyncTimestamps,
  matchesBackgroundSyncTarget,
  type BackgroundSyncAppliedResult,
  type BackgroundSyncPendingChange,
  type BackgroundSyncResult,
} from './backgroundSyncProtocol'
import { mergeIntents, type SyncIntent } from './cloudSyncPolicy'
import { resolveSupabaseUrl } from './supabase'
import type { ChecklistSynchronizationPort } from '../checklist/checklistContracts'

const CROSS_TAB_SYNC_KEY = 'flowboard-sync-event'
const CROSS_TAB_CHANNEL = 'flowboard-sync'

export function createCloudSyncIntentQueue(
  execute: (intent: SyncIntent) => Promise<CloudSynchronizationCommandResult>,
) {
  let desiredIntent: SyncIntent | null = null
  let drainPromise: Promise<CloudSynchronizationCommandResult> | null = null

  const drain = async (): Promise<CloudSynchronizationCommandResult> => {
    let result: CloudSynchronizationCommandResult = { ok: true }
    while (desiredIntent) {
      const intent = desiredIntent
      desiredIntent = null
      result = await execute(intent)
    }
    return result
  }

  const enqueue = (intent: SyncIntent): Promise<CloudSynchronizationCommandResult> => {
    desiredIntent = mergeIntents(desiredIntent, intent)
    if (!drainPromise) {
      drainPromise = drain().finally(() => {
        drainPromise = null
        if (desiredIntent) void enqueue(desiredIntent)
      })
    }
    return drainPromise
  }

  return {
    enqueue,
    clearPending: () => {
      desiredIntent = null
    },
  }
}

export interface CloudSyncLifecycleOptions {
  runtime: CloudSynchronizationRuntime
  remote: CloudSynchronizationRemoteAdapter
  background: BackgroundSyncAdapter
  getConfig: () => SupabaseConfig | null
  getSessionVersion: () => number
  isStarted: () => boolean
  isTerminalError: () => boolean
  shouldProbeWriteCapability: () => boolean
  canReplayQueued: () => boolean
  hasPendingLocalChanges: () => boolean
  onConfigChange: () => void
  refreshWriteCapability: (config: SupabaseConfig) => Promise<boolean>
  hydrateBackgroundState: (
    config: SupabaseConfig,
    isCurrent?: () => boolean,
  ) => Promise<'pull' | 'sync' | null>
  isRecoveryActive: () => boolean
  enqueue: (intent: SyncIntent) => Promise<CloudSynchronizationCommandResult>
}

export type CloudSyncWriteCapability = 'supported' | 'legacy' | 'unavailable' | 'unknown'

export type PreservedBackgroundState = 'none' | 'other-project' | 'snapshot-only'

export interface CloudSyncBackgroundQueueOptions {
  background: BackgroundSyncAdapter
  syncPort: ChecklistSynchronizationPort
  getWriteCapability: () => CloudSyncWriteCapability
  setPreservedState: (state: PreservedBackgroundState) => void
  getLastSeenTime: () => string | null
  setBackgroundRegistration: (state: BackgroundSyncRegistrationState) => void
  shouldPreserveBackgroundState: () => boolean
  registrationStatus: () => CloudSynchronizationSnapshot['backgroundSyncStatus']
  backgroundStatusForWriteCapability: () => CloudSynchronizationSnapshot['backgroundSyncStatus']
  acknowledgeOperationsThrough: (version: number) => void
  updateSnapshot: (partial: Partial<CloudSynchronizationSnapshot>) => void
  onSnapshotRecovery: (
    pending: BackgroundSyncPendingChange<ChecklistData, ChecklistPendingOperation> | null,
    result: BackgroundSyncResult | null,
  ) => void
}

export function createCloudSyncBackgroundQueue({
  background,
  syncPort,
  getWriteCapability,
  setPreservedState,
  getLastSeenTime,
  setBackgroundRegistration,
  shouldPreserveBackgroundState,
  registrationStatus,
  backgroundStatusForWriteCapability,
  acknowledgeOperationsThrough,
  updateSnapshot,
  onSnapshotRecovery,
}: CloudSyncBackgroundQueueOptions) {
  type PendingChange = BackgroundSyncPendingChange<ChecklistData, ChecklistPendingOperation>
  type ReconcileChange = Pick<
    PendingChange,
    | 'id'
    | 'supabaseUrl'
    | 'publishableKey'
    | 'data'
    | 'expectedUpdatedAt'
    | 'operationVersion'
    | 'operations'
    | 'legacy'
    | 'recoveryBaseId'
  >
  const pageChanges = new Map<string, ReconcileChange | null>()
  let latestApplied: { config: SupabaseConfig; updatedAt: string } | null = null
  let adopted: { config: SupabaseConfig; pending: PendingChange; through: number } | null = null
  let unresolvedAttempt: { config: SupabaseConfig; pending: ReconcileChange } | null = null
  const loadForReplay = background.loadForReplay ?? background.load

  const stage = async (
    config: SupabaseConfig,
    captured = syncPort.captureSnapshot(),
    isCurrent: () => boolean = () => true,
    mode?:
      | 'foreground'
      | {
          expectedUpdatedAt: string | null
          isCurrentConfig: () => boolean
          recoveryChangeId: string
        },
  ): Promise<{ changeId: string | null; deferred?: true; recoveryClaimed?: true }> => {
    const foregroundWrite = mode === 'foreground'
    const recovery = typeof mode === 'object' ? mode : undefined
    if (
      captured.operations.length === 0 ||
      (!recovery && (getWriteCapability() !== 'supported' || shouldPreserveBackgroundState()))
    )
      return { changeId: null }
    try {
      const unresolved = unresolvedAttempt?.config === config ? unresolvedAttempt.pending : null
      const expectedUpdatedAt = unresolved
        ? unresolved.expectedUpdatedAt
        : recovery
          ? recovery.expectedUpdatedAt
          : getLastSeenTime()
      const holdForReconciliation = unresolved?.legacy === true
      const staged = await background.stage({
        config,
        data: captured.data,
        expectedUpdatedAt,
        operationVersion: captured.operationVersion,
        operations: captured.operations,
        ...(foregroundWrite && { foregroundWrite: true }),
        ...(holdForReconciliation && { holdForReconciliation: true }),
        ...(recovery && {
          queueAfterRecovery: true,
          recoveryChangeId: recovery.recoveryChangeId,
        }),
      })
      const deferred = staged.foregroundDeferred
      const changeId =
        staged.persisted || (!deferred && staged.registration === 'ready') ? staged.changeId : null
      const current = isCurrent()
      if (changeId && (current || recovery?.isCurrentConfig())) {
        const containsReorder = captured.operations.some(
          ({ transition }) => transition.kind === 'reorder-item',
        )
        pageChanges.set(
          changeId,
          !staged.recoveryClaimed && (!foregroundWrite || deferred) && containsReorder
            ? {
                ...captured,
                id: changeId,
                supabaseUrl: resolveSupabaseUrl(config.projectId),
                publishableKey: config.anonKey,
                expectedUpdatedAt,
                ...(staged.recoveryBaseId && { recoveryBaseId: staged.recoveryBaseId }),
                ...(holdForReconciliation && { legacy: true }),
              }
            : null,
        )
      }
      if (current) {
        setBackgroundRegistration(staged.registration)
        if (!recovery) {
          updateSnapshot({
            backgroundSyncStatus: holdForReconciliation
              ? 'conflict'
              : deferred || staged.registration === 'ready'
                ? 'pending'
                : staged.registration,
          })
        }
      }
      return {
        changeId: current || foregroundWrite || recovery ? changeId : null,
        ...(deferred && { deferred }),
        ...(staged.recoveryClaimed && { recoveryClaimed: true }),
      }
    } catch {
      if (isCurrent()) {
        setBackgroundRegistration('blocked')
        updateSnapshot({ backgroundSyncStatus: 'blocked' })
      }
      return {
        changeId: null,
        ...(foregroundWrite && background.prepareQueuedWrite && { deferred: true }),
      }
    }
  }

  const appliedResultsById = ({ lastResult, appliedResults = [] }: BackgroundSyncStoredState) => {
    const resultsById = new Map(appliedResults.map((result) => [result.changeId, result]))
    if (
      lastResult?.status === 'applied' &&
      lastResult.updatedAt &&
      !resultsById.has(lastResult.changeId)
    ) {
      resultsById.set(lastResult.changeId, {
        ...lastResult,
        status: 'applied',
        updatedAt: lastResult.updatedAt,
      })
    }
    return resultsById
  }

  const rememberApplied = (config: SupabaseConfig, updatedAt: string) => {
    if (
      latestApplied?.config !== config ||
      compareSyncTimestamps(updatedAt, latestApplied.updatedAt) > 0
    ) {
      latestApplied = { config, updatedAt }
    }
  }

  const completedPredecessors = (
    pending: PendingChange,
    resultsById: ReadonlyMap<string, BackgroundSyncAppliedResult>,
  ) =>
    (pending.predecessors ?? []).flatMap(({ changeId, operationVersion }) => {
      const result = resultsById.get(changeId)
      return result?.operationVersion === operationVersion &&
        matchesBackgroundSyncTarget(result, pending)
        ? [result]
        : []
    })

  const captureOperationKeys = () =>
    new Map(
      syncPort
        .captureSnapshot()
        .operations.map(({ version, transition }) => [version, JSON.stringify(transition)]),
    )

  const matchesOutstandingOperation = (
    currentOperations: ReadonlyMap<number, string>,
    operations: ChecklistPendingOperation[],
    through: number,
    after = 0,
  ) =>
    operations.some(
      (operation) =>
        operation.version <= through &&
        operation.version > after &&
        currentOperations.get(operation.version) === JSON.stringify(operation.transition),
    )

  const consumeAppliedResults = (
    config: SupabaseConfig,
    stored: BackgroundSyncStoredState,
    lookedUpIds: string[],
    resultsById = appliedResultsById(stored),
  ): boolean => {
    const {
      pending,
      lastResult,
      backlog = [],
      inFlightChangeIds = [],
      uncertainChanges = [],
    } = stored
    const target = {
      supabaseUrl: resolveSupabaseUrl(config.projectId),
      publishableKey: config.anonKey,
    }
    const ownedResults = [...resultsById.values()].filter(
      (result) => pageChanges.has(result.changeId) && matchesBackgroundSyncTarget(result, target),
    )
    let currentOperations: ReturnType<typeof captureOperationKeys> | undefined
    for (const changeId of lookedUpIds) {
      if (
        !resultsById.has(changeId) &&
        !inFlightChangeIds.includes(changeId) &&
        pending?.id !== changeId &&
        !backlog.some((change) => change.id === changeId) &&
        lastResult?.changeId !== changeId &&
        !(unresolvedAttempt?.config === config && unresolvedAttempt.pending.id === changeId) &&
        !uncertainChanges.some((change) => change.id === changeId)
      ) {
        const localChange = pageChanges.get(changeId)
        if (
          localChange &&
          matchesBackgroundSyncTarget(localChange, target) &&
          matchesOutstandingOperation(
            (currentOperations ??= captureOperationKeys()),
            localChange.operations,
            localChange.operationVersion,
          )
        ) {
          continue
        }
        pageChanges.delete(changeId)
      }
    }
    if (!ownedResults.length) return false

    acknowledgeOperationsThrough(
      Math.max(
        ...ownedResults.map((result) =>
          adopted?.config === config && adopted.pending.id === result.changeId
            ? adopted.through
            : result.operationVersion,
        ),
      ),
    )
    for (const result of ownedResults) {
      pageChanges.delete(result.changeId)
      void background.clearResult(config, result.changeId).catch(() => undefined)
      rememberApplied(config, result.updatedAt)
    }
    return true
  }

  const consumeBeforeReplay = (config: SupabaseConfig, isCurrent: () => boolean) => {
    const lookedUpIds = [...pageChanges.keys()]
    if (!lookedUpIds.length) return
    return loadForReplay(lookedUpIds, config).then(
      (stored) => isCurrent() && consumeAppliedResults(config, stored, lookedUpIds),
    )
  }

  const isOlderThanApplied = (config: SupabaseConfig, updatedAt: string) =>
    latestApplied?.config === config &&
    compareSyncTimestamps(updatedAt, latestApplied.updatedAt) < 0

  const preserveManualRecovery = (config: SupabaseConfig, stored: BackgroundSyncStoredState) => {
    const pending = stored.pending
    if (
      !pending?.manualRecovery ||
      !matchesBackgroundSyncTarget(pending, {
        supabaseUrl: resolveSupabaseUrl(config.projectId),
        publishableKey: config.anonKey,
      })
    ) {
      return false
    }
    setPreservedState('snapshot-only')
    onSnapshotRecovery(pending, stored.lastResult)
    return true
  }

  const replayQueued = (
    config: SupabaseConfig,
    initialRemote: { data: ChecklistData; updatedAt: string } | null,
    isCurrent: () => boolean,
    push: (
      data: ChecklistData,
      expectedUpdatedAt: string | null,
    ) => ReturnType<CloudSynchronizationRemoteAdapter['push']>,
    notifyApplied: (updatedAt: string) => void,
    mode: SyncIntent['replayQueued'],
  ) => {
    const prepare = background.prepareQueuedWrite
    if (!prepare || getWriteCapability() !== 'supported' || shouldPreserveBackgroundState()) return

    return withBackgroundSyncLock('exclusive', async () => {
      const retryOrder = typeof mode === 'object' && mode
      let remote = initialRemote
      let settled = false
      let selectedIds: Set<string> | undefined
      const target = {
        supabaseUrl: resolveSupabaseUrl(config.projectId),
        publishableKey: config.anonKey,
      }
      while (isCurrent()) {
        const lookedUpIds = [...pageChanges.keys()]
        const stored = await background.load(lookedUpIds, config)
        if (!isCurrent()) break
        if (preserveManualRecovery(config, stored)) return { status: 'recovery' as const }
        const results = appliedResultsById(stored)
        settled = consumeAppliedResults(config, stored, lookedUpIds, results) || settled
        if (remote && isOlderThanApplied(config, remote.updatedAt)) {
          return { status: 'stale' as const }
        }
        const pending = stored.pending
        const backlog = stored.backlog?.filter(({ operations }) => operations.length > 0) ?? []
        const targetPending = matchesBackgroundSyncTarget(pending, target) ? pending : null
        if (!selectedIds) {
          selectedIds = new Set(backlog.map(({ id }) => id))
          if (
            targetPending &&
            (backlog.length ||
              mode === 'manual' ||
              retryOrder ||
              (adopted?.config === config && adopted.pending.id === targetPending.id) ||
              (mode === 'resume' && pageChanges.has(targetPending.id)))
          ) {
            selectedIds.add(targetPending.id)
          }
        }
        const batch = backlog[0] ?? targetPending
        if (!batch?.operations?.length || !selectedIds.has(batch.id)) break
        if (retryOrder && batch.id !== retryOrder.changeId) return { status: 'conflict' as const }

        const terminalResult =
          batch === pending
            ? stored.lastResult
            : stored.backlogResults?.find(({ changeId }) => changeId === batch.id)
        if (terminalResult?.status === 'error' && terminalResult.changeId === batch.id) {
          if (mode !== 'manual') return { status: 'error' as const }
        }

        const receipt = results.get(batch.id)
        const applied =
          receipt?.operationVersion === batch.operationVersion &&
          matchesBackgroundSyncTarget(receipt, batch)
            ? receipt.updatedAt
            : null
        const expectedUpdatedAt = remote?.updatedAt ?? null
        const attempts = new Map(stored.uncertainChanges?.map((change) => [change.id, change]))
        const attempt = attempts.get(batch.id)
        const sameTimestamp = (baseline: string | null) =>
          baseline === null || expectedUpdatedAt === null
            ? baseline === expectedUpdatedAt
            : compareSyncTimestamps(baseline, expectedUpdatedAt) === 0
        const baseline = (attempt ?? batch).expectedUpdatedAt
        const fullSnapshotMatches =
          remote &&
          (baseline === null || compareSyncTimestamps(remote.updatedAt, baseline) > 0) &&
          JSON.stringify(toOrderedData(remote.data)) ===
            JSON.stringify(toOrderedData((attempt ?? batch).data))

        const predecessors = completedPredecessors(batch, results)
        const confirmedThrough = Math.max(0, ...predecessors.map((entry) => entry.operationVersion))
        const operations = batch.operations.filter(({ version }) => version > confirmedThrough)
        const reordered = operations.some(({ transition }) => transition.kind === 'reorder-item')
        const replayed = remote && replayChecklistOperations(remote.data, operations)
        const next = replayed ? replayed.merged : batch.data
        let updatedAt = applied ?? (fullSnapshotMatches ? expectedUpdatedAt : null)
        if (
          updatedAt &&
          (!expectedUpdatedAt || compareSyncTimestamps(updatedAt, expectedUpdatedAt) > 0)
        ) {
          return { status: 'stale' as const }
        }
        if (!updatedAt) {
          if (
            predecessors.some(
              ({ updatedAt }) =>
                !expectedUpdatedAt || compareSyncTimestamps(updatedAt, expectedUpdatedAt) > 0,
            )
          ) {
            return { status: 'stale' as const }
          }
          const unresolvedPredecessor = batch.predecessors?.some(
            ({ changeId, operationVersion }) => {
              const previous = attempts.get(changeId)
              return (
                previous &&
                operationVersion > confirmedThrough &&
                operations.some(({ version }) => version <= operationVersion) &&
                !sameTimestamp(previous.expectedUpdatedAt)
              )
            },
          )
          const recovery = batch.recoveryBaseId
            ? findRecoveryReceipt(results.values(), batch.recoveryBaseId, batch)
            : undefined
          const recoveredAt = recovery?.replayedAt ?? recovery?.updatedAt
          const safeOrderBaseline = recoveredAt
            ? sameTimestamp(recoveredAt) && matchesReplayedOrder(next, batch.data, operations)
            : (sameTimestamp(batch.expectedUpdatedAt) && !batch.legacyBaselineChanged) ||
              batch.predecessors?.some(
                ({ changeId, canAdvance }) =>
                  canAdvance &&
                  predecessors.some(
                    (result) => result.changeId === changeId && sameTimestamp(result.updatedAt),
                  ),
              )
          const legacyReplayDiffers =
            batch.legacy &&
            replayed &&
            JSON.stringify(toOrderedData(next)) !== JSON.stringify(toOrderedData(batch.data))
          if (
            (attempt && !sameTimestamp(attempt.expectedUpdatedAt)) ||
            unresolvedPredecessor ||
            (!remote && batch.expectedUpdatedAt !== null) ||
            (replayed && replayed.skippedOperations > 0)
          ) {
            return { status: 'conflict' as const }
          }
          if (reordered && (!safeOrderBaseline || legacyReplayDiffers || retryOrder)) {
            const retry =
              expectedUpdatedAt &&
              batch.recoveryBaseId &&
              !attempt &&
              !legacyReplayDiffers &&
              operations.every(({ transition }) => transition.kind === 'reorder-item')
                ? { changeId: batch.id, updatedAt: expectedUpdatedAt }
                : undefined
            if (!retry || !retryOrder || !sameTimestamp(retryOrder.updatedAt)) {
              return { status: 'conflict' as const, retry }
            }
          } else if (retryOrder) {
            return { status: 'conflict' as const }
          }
          if (remote && replayed && !replayed.changed) updatedAt = remote.updatedAt
        }

        let sent = false
        if (!updatedAt) {
          if (!(await prepare(config, batch, next, expectedUpdatedAt))) {
            return { status: 'conflict' as const }
          }
          if (!isCurrent()) {
            await background.settleAttempt?.(config, batch.id, 'not-applied')
            break
          }
          try {
            const result = await push(next, expectedUpdatedAt)
            if (result.outcome === 'conflict') {
              await background.settleAttempt?.(config, batch.id, 'not-applied')
              return { status: 'conflict' as const }
            }
            if (!result.updatedAt) throw new Error('Cloud write did not return updated_at')
            updatedAt = result.updatedAt
            sent = true
          } catch (error) {
            await background.settleAttempt?.(config, batch.id, 'uncertain').catch(() => {})
            throw error
          }
        }

        const acknowledgment = await background.acknowledge(
          config,
          batch.id,
          updatedAt,
          sent ? true : undefined,
        )
        if (acknowledgment !== 'acknowledged' && acknowledgment !== 'newer-pending') {
          return { status: 'conflict' as const }
        }
        if (sent) notifyApplied(updatedAt)
        if (!isCurrent()) break
        if (sent) remote = { data: next, updatedAt }
        consumeAppliedResults(
          config,
          {
            pending: null,
            lastResult: null,
            appliedResults: [
              {
                status: 'applied',
                changeId: batch.id,
                operationVersion: batch.operationVersion,
                ...target,
                updatedAt,
              },
            ],
          },
          [batch.id],
        )
        rememberApplied(config, updatedAt)
        settled = true
        if (retryOrder) break
      }
      return { status: 'ready' as const, remote, settled }
    })
  }

  const reconcilePull = async (
    config: SupabaseConfig,
    remote: { data: ChecklistData; updatedAt: string } | null,
    isCurrent: () => boolean,
  ) => {
    const restored = adopted?.config === config ? adopted : null
    const previouslyBlocked =
      unresolvedAttempt?.config === config ? unresolvedAttempt.pending : null
    const lookedUpIds = new Set(pageChanges.keys())
    if (restored) lookedUpIds.add(restored.pending.id)
    if (previouslyBlocked) lookedUpIds.add(previouslyBlocked.id)
    if (!lookedUpIds.size && !background.prepareQueuedWrite) return false
    const changeIds = [...lookedUpIds]
    const stored = await loadForReplay(changeIds, config)
    if (!isCurrent()) return false
    if (preserveManualRecovery(config, stored)) return 'recovery' as const
    if (!lookedUpIds.size) return false
    const resultsById = appliedResultsById(stored)
    const confirmed = consumeAppliedResults(config, stored, changeIds, resultsById)
    const legacyPending = restored?.pending.legacy ? restored.pending : null
    const legacyOrder = legacyPending?.operations.filter(
      ({ transition }) => transition.kind === 'reorder-item',
    )
    if (!remote) {
      if (
        legacyPending?.expectedUpdatedAt &&
        legacyOrder?.length &&
        !resultsById.has(legacyPending.id) &&
        matchesOutstandingOperation(captureOperationKeys(), legacyOrder, restored?.through ?? 0)
      ) {
        unresolvedAttempt = { config, pending: legacyPending }
      }
      return false
    }
    if (isOlderThanApplied(config, remote.updatedAt)) return false

    const { pending, uncertainChanges = [] } = stored
    const recoveredPrefix = restored && completedPredecessors(restored.pending, resultsById)
    for (const result of recoveredPrefix || []) rememberApplied(config, result.updatedAt)
    if (isOlderThanApplied(config, remote.updatedAt)) return false
    if (restored && recoveredPrefix?.length && restored.through) {
      const confirmedThrough = Math.max(
        ...recoveredPrefix.map(({ operationVersion }) => operationVersion),
      )
      acknowledgeOperationsThrough(Math.min(restored.through, confirmedThrough))
    }
    const target = {
      supabaseUrl: resolveSupabaseUrl(config.projectId),
      publishableKey: config.anonKey,
    }
    const knownPending = pending && lookedUpIds.has(pending.id) ? pending : restored?.pending
    const relatedIds = new Set(knownPending?.predecessors?.map(({ changeId }) => changeId))
    const ownedAttempts = uncertainChanges.filter(
      (change) =>
        (lookedUpIds.has(change.id) || relatedIds.has(change.id)) &&
        matchesBackgroundSyncTarget(change, target),
    )
    const remoteDigest = knownPending?.predecessors?.some(({ snapshotDigest }) => snapshotDigest)
      ? await getBackgroundSnapshotDigest(remote.data)
      : undefined
    if (!isCurrent()) return false
    const remoteSnapshot = JSON.stringify(toOrderedData(remote.data))
    const currentOperations = captureOperationKeys()
    const legacyBaselineMatches =
      legacyPending?.expectedUpdatedAt != null &&
      compareSyncTimestamps(remote.updatedAt, legacyPending.expectedUpdatedAt) === 0
    const legacyOrderHasUnsafeBaseline =
      legacyPending &&
      legacyOrder?.length &&
      (!legacyBaselineMatches ||
        legacyPending.legacyBaselineChanged ||
        JSON.stringify(
          toOrderedData(replayChecklistOperations(remote.data, legacyPending.operations).merged),
        ) !== JSON.stringify(toOrderedData(legacyPending.data)))
    const isNewerUnconfirmedChange = (changeId: string, baseline?: string | null) =>
      !resultsById.has(changeId) &&
      baseline !== undefined &&
      (baseline === null || compareSyncTimestamps(remote.updatedAt, baseline) > 0)
    const localVersion = (changeId: string, operationVersion: number) =>
      restored &&
      (restored.pending.id === changeId ||
        restored.pending.predecessors?.some((entry) => entry.changeId === changeId))
        ? Math.min(restored.through, operationVersion)
        : operationVersion
    let matchingBatch: { changeId: string; through: number } | undefined
    const match = (
      changeId: string,
      operationVersion: number,
      baseline: string | null | undefined,
      operations: ChecklistPendingOperation[],
    ) => {
      const through = localVersion(changeId, operationVersion)
      if (
        through > (matchingBatch?.through ?? 0) &&
        (isNewerUnconfirmedChange(changeId, baseline) ||
          (changeId === legacyPending?.id &&
            legacyBaselineMatches &&
            !resultsById.has(changeId))) &&
        matchesOutstandingOperation(currentOperations, operations, through)
      ) {
        matchingBatch = { changeId, through }
      }
    }
    const snapshots = new Map<string, { change: ReconcileChange; hasAttempt: boolean }>(
      ownedAttempts.map((change) => [change.id, { change, hasAttempt: true }]),
    )
    for (const change of [
      knownPending,
      restored?.pending,
      previouslyBlocked,
      ...pageChanges.values(),
    ]) {
      if (change && matchesBackgroundSyncTarget(change, target) && !snapshots.has(change.id)) {
        snapshots.set(change.id, { change, hasAttempt: false })
      }
    }
    if (knownPending && matchesBackgroundSyncTarget(knownPending, target)) {
      for (const predecessor of knownPending.predecessors ?? []) {
        if (remoteDigest && predecessor.snapshotDigest === remoteDigest) {
          match(
            predecessor.changeId,
            predecessor.operationVersion,
            predecessor.expectedUpdatedAt,
            knownPending.operations,
          )
        }
      }
    }
    for (const { change } of snapshots.values()) {
      if (remoteSnapshot === JSON.stringify(toOrderedData(change.data))) {
        match(change.id, change.operationVersion, change.expectedUpdatedAt, change.operations)
      }
    }
    if (matchingBatch) {
      const { changeId, through } = matchingBatch
      await background.acknowledge(config, changeId, remote.updatedAt)
      if (!isCurrent()) return false
      acknowledgeOperationsThrough(through)
      pageChanges.delete(changeId)
      void background.clearResult(config, changeId).catch(() => undefined)
      rememberApplied(config, remote.updatedAt)
    }
    const unresolved = [...snapshots.values()].find(
      ({ change, hasAttempt }) =>
        (hasAttempt ||
          !change.recoveryBaseId ||
          !stored.backlog?.some(({ id }) => id === change.id)) &&
        (isNewerUnconfirmedChange(change.id, change.expectedUpdatedAt) ||
          (change.id === legacyPending?.id &&
            legacyOrderHasUnsafeBaseline &&
            !resultsById.has(change.id))) &&
        matchesOutstandingOperation(
          currentOperations,
          hasAttempt
            ? change.operations
            : change.operations.filter(({ transition }) => transition.kind === 'reorder-item'),
          localVersion(change.id, change.operationVersion),
          matchingBatch?.through,
        ),
    )
    if (unresolved) {
      unresolvedAttempt = { config, pending: unresolved.change }
      return false
    }
    unresolvedAttempt = null
    if (restored && adopted === restored && pending?.id !== restored.pending.id) {
      adopted = null
    }
    return confirmed || Boolean(matchingBatch)
  }

  const hydrate = async (
    config: SupabaseConfig,
    isCurrent: () => boolean = () => true,
    reason: 'restore' | 'worker-result' = 'restore',
  ): Promise<'pull' | 'sync' | null> => {
    try {
      const registration = await background.getRegistrationState()
      if (!isCurrent()) return null
      setBackgroundRegistration(registration)
      const lookedUpIds = [...pageChanges.keys()]
      const load = reason === 'restore' ? loadForReplay : background.load
      const stored = await load(lookedUpIds, config)
      if (!isCurrent()) return null
      if (preserveManualRecovery(config, stored)) return null
      setPreservedState('none')
      onSnapshotRecovery(null, null)
      const target = {
        supabaseUrl: resolveSupabaseUrl(config.projectId),
        publishableKey: config.anonKey,
      }
      const resultMatchesConfig = matchesBackgroundSyncTarget(stored.lastResult, target)
      const hasForeignAppliedResult =
        resultMatchesConfig &&
        stored.lastResult?.status === 'applied' &&
        !pageChanges.has(stored.lastResult.changeId)
      const ownsPending = stored.pending !== null && pageChanges.has(stored.pending.id)
      const ownsArchivedBatch = stored.backlog?.some(({ id }) => pageChanges.has(id))
      const resultsById = appliedResultsById(stored)
      const confirmedApplied = consumeAppliedResults(config, stored, lookedUpIds, resultsById)
      const matchesConfig = !stored.pending || matchesBackgroundSyncTarget(stored.pending, target)
      if (!matchesConfig) {
        setPreservedState('other-project')
        updateSnapshot({ backgroundSyncStatus: backgroundStatusForWriteCapability() })
        return confirmedApplied ? 'pull' : null
      }

      const hasOwnedInFlight = stored.inFlightChangeIds?.some((changeId) =>
        pageChanges.has(changeId),
      )
      if (reason === 'worker-result' && hasOwnedInFlight) return null

      const pendingOperations = stored.pending?.operations ?? []
      const pendingId = stored.pending?.id
      const shouldReconcilePending =
        stored.pending?.legacy ||
        pendingOperations.some(({ transition }) => transition.kind === 'reorder-item') ||
        stored.uncertainChanges?.some(
          (change) =>
            matchesBackgroundSyncTarget(change, target) &&
            (change.id === pendingId ||
              stored.pending?.predecessors?.some(({ changeId }) => changeId === change.id)),
        )
      if (pendingOperations.length && !ownsPending && !ownsArchivedBatch) {
        if (
          hasOwnedInFlight ||
          stored.uncertainChanges?.some((change) => pageChanges.has(change.id))
        ) {
          return null
        }
        if (reason === 'worker-result') return 'pull'
        if (stored.pending) {
          const evidence = completedPredecessors(stored.pending, resultsById)
          for (const result of evidence) rememberApplied(config, result.updatedAt)
          const confirmedThrough = Math.max(0, ...evidence.map((entry) => entry.operationVersion))
          const remaining = pendingOperations.filter(
            (operation) => operation.version > confirmedThrough,
          )
          syncPort.restorePendingOperations(remaining)
          if (shouldReconcilePending || background.prepareQueuedWrite) {
            adopted = {
              config,
              pending: stored.pending,
              through: remaining[remaining.length - 1]?.version ?? 0,
            }
            pageChanges.set(stored.pending.id, null)
            if (remaining.length) {
              await background.adoptPending(stored.pending)
              if (!isCurrent()) return null
            }
          }
        }
      }
      if (
        reason === 'worker-result' &&
        ownsPending &&
        pendingOperations.length &&
        pendingId &&
        !shouldReconcilePending &&
        !background.prepareQueuedWrite
      ) {
        await background.clear(config, pendingId)
        if (!isCurrent()) return null
      }
      const hasSnapshotConflict =
        stored.pending !== null &&
        pendingOperations.length === 0 &&
        stored.pending.status === 'conflict' &&
        resultMatchesConfig &&
        stored.lastResult?.status === 'conflict' &&
        stored.lastResult.changeId === stored.pending.id
      const hasTerminalBackgroundError =
        resultMatchesConfig &&
        stored.lastResult?.status === 'error' &&
        stored.pending?.id === stored.lastResult.changeId
      if (
        stored.lastResult &&
        resultMatchesConfig &&
        stored.lastResult.status !== 'applied' &&
        !hasTerminalBackgroundError &&
        !hasSnapshotConflict
      ) {
        await background.clearResult(config, stored.lastResult.changeId)
        if (!isCurrent()) return null
      }

      if (hasTerminalBackgroundError) {
        if (pendingOperations.length) {
          updateSnapshot({ hasPendingLocalChanges: true, backgroundSyncStatus: 'error' })
          return null
        }
        setPreservedState('snapshot-only')
        onSnapshotRecovery(stored.pending, stored.lastResult)
        updateSnapshot({ backgroundSyncStatus: backgroundStatusForWriteCapability() })
        return null
      }

      if (stored.pending && pendingOperations.length) {
        updateSnapshot({
          ...(syncPort.captureSnapshot().operations.length ? { hasPendingLocalChanges: true } : {}),
          backgroundSyncStatus: backgroundStatusForWriteCapability(),
        })
        return 'sync'
      }
      if (stored.pending) {
        setPreservedState('snapshot-only')
        onSnapshotRecovery(stored.pending, stored.lastResult)
        updateSnapshot({ backgroundSyncStatus: backgroundStatusForWriteCapability() })
        return null
      }
      if (stored.backlog?.length) {
        updateSnapshot({ hasPendingLocalChanges: true, backgroundSyncStatus: registrationStatus() })
        return 'sync'
      }
      if (hasForeignAppliedResult || confirmedApplied) {
        const currentOperations = syncPort.captureSnapshot().operations
        updateSnapshot({
          ...(currentOperations.length ? { hasPendingLocalChanges: true } : {}),
          backgroundSyncStatus: registrationStatus(),
        })
        return 'pull'
      }
      updateSnapshot({
        hasPendingLocalChanges: false,
        backgroundSyncStatus: registrationStatus(),
      })
      return null
    } catch {
      if (!isCurrent()) return null
      setBackgroundRegistration('blocked')
      updateSnapshot({ backgroundSyncStatus: 'blocked' })
      return null
    }
  }

  return {
    stage,
    trackRecoveryChange: (changeId: string) => {
      pageChanges.set(changeId, null)
    },
    forgetChange: (changeId: string) => pageChanges.delete(changeId),
    hydrate,
    consumeBeforeReplay,
    reconcilePull,
    replayQueued,
    isOlderThanApplied,
    rememberApplied,
    hasUnresolvedAttempt: (config: SupabaseConfig) => unresolvedAttempt?.config === config,
  }
}

export function createCloudSyncLifecycle({
  runtime,
  remote,
  background,
  getConfig,
  getSessionVersion,
  isStarted,
  isTerminalError,
  isRecoveryActive,
  shouldProbeWriteCapability,
  canReplayQueued,
  hasPendingLocalChanges,
  onConfigChange,
  refreshWriteCapability,
  hydrateBackgroundState,
  enqueue,
}: CloudSyncLifecycleOptions) {
  let realtimeTimer: ReturnType<typeof setTimeout> | null = null
  let periodicTimer: ReturnType<typeof setInterval> | null = null
  let unsubscribeOnline: (() => void) | null = null
  let unsubscribeVisibility: (() => void) | null = null
  let unsubscribeCrossTab: (() => void) | null = null
  let unsubscribeBackgroundResults: (() => void) | null = null
  let unsubscribeRemote: (() => void) | null = null

  const stopPeriodicPull = () => {
    if (periodicTimer !== null) runtime.clearInterval(periodicTimer)
    periodicTimer = null
  }

  const startPeriodicPull = () => {
    stopPeriodicPull()
    if (
      !isStarted() ||
      !getConfig() ||
      runtime.isDocumentHidden() ||
      isTerminalError() ||
      isRecoveryActive()
    )
      return
    periodicTimer = runtime.setInterval(() => {
      if (!runtime.isDocumentHidden()) {
        const config = getConfig()
        if (config && shouldProbeWriteCapability()) void refreshWriteCapability(config)
        void enqueue({ kind: 'pull', forcePull: false, skipFirstImport: false })
      }
    }, MS.PERIODIC_PULL)
  }

  const stopRemoteSubscription = () => {
    unsubscribeRemote?.()
    unsubscribeRemote = null
    if (realtimeTimer !== null) runtime.clearTimeout(realtimeTimer)
    realtimeTimer = null
  }

  const startRemoteSubscription = () => {
    stopRemoteSubscription()
    const config = getConfig()
    if (!config || isTerminalError() || isRecoveryActive()) return
    unsubscribeRemote = remote.subscribe(config, () => {
      if (realtimeTimer !== null) runtime.clearTimeout(realtimeTimer)
      realtimeTimer = runtime.setTimeout(() => {
        realtimeTimer = null
        void enqueue({ kind: 'pull', forcePull: true, skipFirstImport: false })
      }, MS.REALTIME_DEBOUNCE)
    })
  }

  const connectRuntime = () => {
    if (unsubscribeOnline) return
    unsubscribeOnline = runtime.subscribeOnline(() => {
      const config = getConfig()
      if (!config || isTerminalError() || isRecoveryActive()) return
      const activeSessionVersion = getSessionVersion()
      void (async () => {
        if (shouldProbeWriteCapability()) await refreshWriteCapability(config)
        if (
          getConfig() !== config ||
          getSessionVersion() !== activeSessionVersion ||
          !isStarted() ||
          isTerminalError()
        )
          return
        const hasPendingChanges = hasPendingLocalChanges()
        const replay = canReplayQueued()
        void enqueue({
          kind: hasPendingChanges ? (replay ? 'sync' : 'push') : 'pull',
          forcePull: replay || !hasPendingChanges,
          skipFirstImport: false,
          ...(replay && { replayQueued: 'resume', skipUnchangedPush: true }),
        })
      })()
    })
    unsubscribeVisibility = runtime.subscribeVisibility(() => {
      if (runtime.isDocumentHidden()) {
        stopPeriodicPull()
        return
      }
      const config = getConfig()
      if (config && !isTerminalError() && !isRecoveryActive()) {
        if (shouldProbeWriteCapability()) void refreshWriteCapability(config)
        void enqueue({ kind: 'pull', forcePull: false, skipFirstImport: false })
      }
      startPeriodicPull()
    })
    unsubscribeCrossTab = runtime.subscribeCrossTab((event: CloudSyncRuntimeEvent) => {
      if (event.type === 'config-changed') {
        onConfigChange()
        return
      }
      if (getConfig() && !isTerminalError() && !isRecoveryActive()) {
        void enqueue({ kind: 'pull', forcePull: true, skipFirstImport: false })
      }
    })
    unsubscribeBackgroundResults = background.subscribeResults(() => {
      const config = getConfig()
      if (!config || shouldProbeWriteCapability() || isRecoveryActive()) return
      const activeSessionVersion = getSessionVersion()
      const isCurrent = () =>
        isStarted() && getSessionVersion() === activeSessionVersion && getConfig() === config
      void hydrateBackgroundState(config, isCurrent).then((kind) => {
        if (kind && isCurrent()) {
          void enqueue({
            kind,
            forcePull: true,
            skipFirstImport: false,
            skipUnchangedPush: true,
          })
        }
      })
    })
  }

  const disconnectRuntime = () => {
    unsubscribeOnline?.()
    unsubscribeVisibility?.()
    unsubscribeCrossTab?.()
    unsubscribeBackgroundResults?.()
    unsubscribeOnline = null
    unsubscribeVisibility = null
    unsubscribeCrossTab = null
    unsubscribeBackgroundResults = null
    stopRemoteSubscription()
    stopPeriodicPull()
  }

  return {
    connectRuntime,
    disconnectRuntime,
    startPeriodicPull,
    stopPeriodicPull,
    startRemoteSubscription,
    stopRemoteSubscription,
  }
}

export function createBrowserCloudSynchronizationRuntime(): CloudSynchronizationRuntime {
  const instanceId = Math.random().toString(36).slice(2)
  return {
    setTimeout: (callback, delay) => setTimeout(callback, delay),
    clearTimeout: (timer) => clearTimeout(timer),
    setInterval: (callback, delay) => setInterval(callback, delay),
    clearInterval: (timer) => clearInterval(timer),
    isDocumentHidden: () => typeof document !== 'undefined' && document.hidden,
    subscribeOnline: (listener) => {
      if (typeof window === 'undefined') return () => undefined
      window.addEventListener('online', listener)
      return () => window.removeEventListener('online', listener)
    },
    subscribeVisibility: (listener) => {
      if (typeof document === 'undefined') return () => undefined
      document.addEventListener('visibilitychange', listener)
      return () => document.removeEventListener('visibilitychange', listener)
    },
    subscribeCrossTab: (listener) => {
      if (typeof window === 'undefined') return () => undefined
      const channel =
        typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CROSS_TAB_CHANNEL) : null
      if (channel) {
        channel.onmessage = (event) => {
          if (event.data?.source === instanceId) return
          const payload = parseCrossTabEvent(event.data)
          if (payload) listener(payload)
        }
      }
      const handleStorage = (event: StorageEvent) => {
        if (event.key !== CROSS_TAB_SYNC_KEY || !event.newValue) return
        try {
          const payload = JSON.parse(event.newValue) as { source?: string }
          if (payload.source === instanceId) return
          const eventPayload = parseCrossTabEvent(payload)
          if (eventPayload) listener(eventPayload)
        } catch {
          return
        }
      }
      window.addEventListener('storage', handleStorage)
      return () => {
        channel?.close()
        window.removeEventListener('storage', handleStorage)
      }
    },
    broadcast: (event) => {
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel(CROSS_TAB_CHANNEL)
        channel.postMessage({ ...event, source: instanceId })
        channel.close()
        return
      }
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(CROSS_TAB_SYNC_KEY, JSON.stringify({ ...event, source: instanceId }))
      }
    },
    now: () => new Date(),
  }
}

function parseCrossTabEvent(value: unknown): CloudSyncRuntimeEvent | null {
  if (!value || typeof value !== 'object') return null
  const payload = value as Record<string, unknown>
  if (payload.type === 'config-changed') return { type: 'config-changed' }
  if (payload.type === 'sync-updated' && typeof payload.updatedAt === 'string') {
    return { type: 'sync-updated', updatedAt: payload.updatedAt }
  }
  if (typeof payload.updatedAt === 'string') {
    return { type: 'sync-updated', updatedAt: payload.updatedAt }
  }
  return null
}
