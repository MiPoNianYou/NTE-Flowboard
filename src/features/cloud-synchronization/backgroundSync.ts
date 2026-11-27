import type { ChecklistData } from '../../shared/data/checklistData'
import type { ChecklistPendingOperation } from '../checklist/checklistContracts'
import {
  matchesReplayedOrder,
  replayChecklistOperations,
} from '../checklist/model/checklistOperationReplay'
import { toOrderedData } from '../../shared/data/checklistSerialization'
import { registerAppServiceWorker } from '../../shared/platform/appServiceWorker'
import type { SupabaseConfig } from './cloudSyncContracts'
import { resolveSupabaseUrl } from './supabase'
import {
  acknowledgeBackgroundSync,
  BACKGROUND_SYNC_APPLIED_KEY_PREFIX,
  BACKGROUND_SYNC_BACKLOG_KEY_PREFIX,
  BACKGROUND_SYNC_DB_NAME,
  BACKGROUND_SYNC_DB_VERSION,
  BACKGROUND_SYNC_STATE_KEY,
  BACKGROUND_SYNC_STATE_STORE,
  BACKGROUND_SYNC_TAG,
  compareSyncTimestamps,
  isValidBackgroundSyncTimestamp,
  matchesBackgroundSyncTarget,
  normalizeBackgroundSyncState,
  type BackgroundSyncAppliedResult,
  type BackgroundSyncPendingChange,
  type BackgroundSyncResult,
  type BackgroundSyncStoredState as ProtocolBackgroundSyncStoredState,
} from './backgroundSyncProtocol'

export type BackgroundSyncRegistrationState = 'ready' | 'unsupported' | 'blocked'

const LEGACY_DATABASE = 'flowboard-background'
const LEGACY_IMPORT_KEY_PREFIX = 'legacy-import'
const PARKED_LEGACY_KEY = 'legacy-recovery'

export type BackgroundSyncStoredState = ProtocolBackgroundSyncStoredState<
  ChecklistData,
  ChecklistPendingOperation
> & {
  appliedResults?: BackgroundSyncAppliedResult[]
  inFlightChangeIds?: string[]
  uncertainChanges?: StagedChange[]
  backlog?: StagedChange[]
  backlogResults?: BackgroundSyncResult[]
}

type StagedChange = BackgroundSyncPendingChange<ChecklistData, ChecklistPendingOperation>
type BackgroundSyncTarget = Pick<StagedChange, 'supabaseUrl' | 'publishableKey'>
type BacklogEntry = { pending: StagedChange; lastResult: BackgroundSyncResult | null }

type BackgroundSyncAttempt = BackgroundSyncTarget & {
  status: 'in-flight' | 'uncertain'
  changeId: string
  pending: StagedChange
  source?: 'page'
  previousAttempt?: boolean
}

interface BackgroundSyncStageInput {
  config: SupabaseConfig
  data: ChecklistData
  expectedUpdatedAt: string | null
  operationVersion: number
  operations: ChecklistPendingOperation[]
  foregroundWrite?: true
  holdForReconciliation?: true
  queueAfterRecovery?: true
  recoveryChangeId?: string
}

interface BackgroundSyncReplacementInput {
  data: ChecklistData
  expectedUpdatedAt: string | null
  operationVersion: number
}

type BackgroundSyncAcknowledgeResult = 'acknowledged' | 'newer-pending' | 'missing' | 'mismatch'

export interface BackgroundSyncAdapter {
  getRegistrationState: () => Promise<BackgroundSyncRegistrationState>
  subscribeResults: (listener: () => void) => () => void
  load: (
    changeIds?: readonly string[],
    config?: SupabaseConfig,
  ) => Promise<BackgroundSyncStoredState>
  loadForReplay?: BackgroundSyncAdapter['load']
  adoptPending: (pending: StagedChange) => Promise<void>
  claimRecovery?: (config: SupabaseConfig, changeId: string) => Promise<BacklogEntry | null>
  prepareQueuedWrite?: (
    config: SupabaseConfig,
    original: StagedChange,
    data: ChecklistData,
    expectedUpdatedAt: string | null,
  ) => Promise<boolean>
  stage: (input: BackgroundSyncStageInput) => Promise<{
    changeId: string
    registration: BackgroundSyncRegistrationState
    persisted?: true
    foregroundDeferred?: true
    recoveryClaimed?: true
    recoveryBaseId?: string
  }>
  acknowledge: (
    config: SupabaseConfig,
    changeId: string,
    updatedAt: string,
    write?: true | 'recovery',
  ) => Promise<BackgroundSyncAcknowledgeResult>
  settleAttempt?: (
    config: SupabaseConfig,
    changeId: string,
    outcome: 'not-applied' | 'uncertain',
  ) => Promise<void>
  recordConflict: (
    config: SupabaseConfig,
    changeId: string,
    updatedAt: string | null,
  ) => Promise<boolean>
  replacePending: (
    config: SupabaseConfig,
    changeId: string,
    input: BackgroundSyncReplacementInput,
  ) => Promise<string | null>
  clearResult: (config: SupabaseConfig, changeId: string) => Promise<boolean>
  clear: (config?: SupabaseConfig, pendingChangeId?: string) => Promise<void>
}

export function createBrowserBackgroundSyncAdapter(): BackgroundSyncAdapter {
  const enqueueStateOperation = createStateOperationQueue()
  let previousStage: StagedChange | null = null
  const load: BackgroundSyncAdapter['load'] = (changeIds, config) =>
    enqueueStateOperation(() => loadState(changeIds, config))

  return {
    getRegistrationState: detectBackgroundSyncRegistration,
    subscribeResults: subscribeToResults,
    load,
    loadForReplay: (changeIds, config) =>
      withBackgroundSyncLock('shared', () => load(changeIds, config)),
    adoptPending: (pending) =>
      enqueueStateOperation(() => {
        previousStage = pending
        return Promise.resolve()
      }),
    claimRecovery: (config, changeId) =>
      enqueueStateOperation(() =>
        mutateState<BacklogEntry | null>((state) => {
          const pending = state.pending
          if (!pending || !isRecoveryFor(pending, changeId, targetForConfig(config))) {
            return { result: null }
          }
          const claimed = {
            pending: { ...pending, manualRecovery: true as const },
            lastResult: state.lastResult,
          }
          return { nextState: pending.manualRecovery ? undefined : claimed, result: claimed }
        }),
      ),
    stage: (input) =>
      enqueueStateOperation(async () => {
        const { config, data, expectedUpdatedAt, operationVersion, operations } = input
        const changeId = createChangeId()
        const registration = await getSyncRegistration().catch(() => null)
        const sync = registration?.sync
        const target = targetForConfig(config)
        const registrationState = sync ? 'ready' : registration ? 'unsupported' : 'blocked'
        if (!sync && !input.queueAfterRecovery) {
          const stored = input.foregroundWrite
            ? await loadState([], config)
            : !operations.length || typeof globalThis.indexedDB === 'undefined'
              ? null
              : await readState()
          if (!stored?.pending?.manualRecovery) {
            return {
              changeId,
              registration: registrationState,
              ...((stored?.pending || stored?.backlog?.length) && { foregroundDeferred: true }),
            }
          }
        }
        const snapshotDigest = await getBackgroundSnapshotDigest(data)

        const pending: StagedChange = {
          id: changeId,
          ...target,
          data: structuredClone(data),
          expectedUpdatedAt,
          operationVersion,
          operations: structuredClone(operations),
          ...(snapshotDigest && { snapshotDigest }),
          ...(input.holdForReconciliation && { legacy: true, legacyBaselineChanged: true }),
          status: 'pending',
          queuedAt: new Date().toISOString(),
        }
        if (previousStage) linkPredecessors(pending, previousStage)
        const write = await mutateState<'staged' | 'deferred' | 'foreign' | 'recovery' | 'claimed'>(
          (state, store, _evidence, backlog) => {
            const replaced = state.pending
            if (
              (input.foregroundWrite || input.queueAfterRecovery || replaced?.manualRecovery) &&
              replaced &&
              !matchesBackgroundSyncTarget(replaced, target)
            ) {
              return { result: 'foreign' }
            }
            if (input.recoveryChangeId) {
              const base =
                replaced && isRecoveryFor(replaced, input.recoveryChangeId, target)
                  ? replaced
                  : null
              pending.recoveryBaseId = base?.id ?? input.recoveryChangeId
              if (
                base &&
                !base.manualRecovery &&
                !backlog.some((entry) => entry.pending.operations.length)
              ) {
                const replayed = replayChecklistOperations(base.data, operations)
                if (
                  !replayed.skippedOperations &&
                  matchesReplayedOrder(replayed.merged, data, operations)
                ) {
                  const result = matchingBatchResult(state.lastResult, base)
                  const conflict = result?.status === 'conflict' ? result : null
                  return {
                    nextState: {
                      pending: {
                        id: changeId,
                        ...target,
                        data: replayed.merged,
                        expectedUpdatedAt: base.expectedUpdatedAt,
                        operationVersion,
                        operations: [],
                        manualRecovery: true,
                        replacesRecoveryId: base.id,
                        status: conflict ? 'conflict' : 'pending',
                        queuedAt: pending.queuedAt,
                      },
                      lastResult: conflict && { ...conflict, changeId, operationVersion },
                    },
                    result: 'claimed',
                  }
                }
              }
            }
            if (
              replaced?.manualRecovery ||
              (input.queueAfterRecovery && !replaced?.operations.length)
            ) {
              if (replaced?.manualRecovery) pending.recoveryBaseId ??= replaced.id
              const latest = backlog[backlog.length - 1]
              const supersedesLatest =
                latest &&
                latest.pending.id === previousStage?.id &&
                coversPendingJournal(pending, latest.pending)
              return {
                nextBacklog: [
                  ...(supersedesLatest ? backlog.slice(0, -1) : backlog),
                  { pending, lastResult: null },
                ],
                result: 'recovery',
              }
            }
            const archiveReplaced =
              replaced &&
              (replaced.legacy || replaced.operations?.length) &&
              !(previousStage?.id === replaced.id && coversPendingJournal(pending, replaced))
            const deferred = Boolean(input.foregroundWrite && (backlog.length || archiveReplaced))
            if (input.foregroundWrite && !deferred) {
              savePageAttempt(store, pending)
            }
            return {
              nextState: { pending, lastResult: null },
              nextBacklog: archiveReplaced
                ? [
                    ...backlog,
                    {
                      pending: replaced,
                      lastResult: matchingBatchResult(state.lastResult, replaced),
                    },
                  ]
                : undefined,
              result: deferred ? 'deferred' : 'staged',
            }
          },
          { backlogTarget: (state) => state.pending ?? target },
        )
        if (write === 'foreign')
          return { changeId, registration: registrationState, foregroundDeferred: true }
        if (write === 'claimed')
          return {
            changeId,
            registration: registrationState,
            persisted: true,
            recoveryClaimed: true,
          }
        previousStage = pending
        if (write === 'deferred' || write === 'recovery' || !sync) {
          return {
            changeId,
            registration: registrationState,
            persisted: true,
            foregroundDeferred: true,
            ...(pending.recoveryBaseId && { recoveryBaseId: pending.recoveryBaseId }),
          }
        }
        if (input.holdForReconciliation) return { changeId, registration: 'ready' }
        try {
          await sync.register(BACKGROUND_SYNC_TAG)
          return { changeId, registration: 'ready' }
        } catch {
          return { changeId, registration: 'blocked', persisted: true }
        }
      }),
    prepareQueuedWrite: (config, original, data, expectedUpdatedAt) =>
      enqueueStateOperation(async () => {
        const target = targetForConfig(config)
        if (!matchesBackgroundSyncTarget(original, target)) return false
        const snapshotDigest = await getBackgroundSnapshotDigest(data)
        const changeId = original.id
        const prepared = await mutateState<StagedChange | null>(
          (state, store, evidence, backlog) => {
            if (
              state.pending?.manualRecovery &&
              matchesBackgroundSyncTarget(state.pending, target)
            ) {
              return { result: null }
            }
            const archived = backlog.find(({ pending }) => pending.operations.length > 0)
            const queued = archived?.pending ?? state.pending
            if (
              queued?.id !== changeId ||
              !matchesBackgroundSyncTarget(queued, target) ||
              JSON.stringify(queued) !== JSON.stringify(original)
            ) {
              return { result: null }
            }
            const receipt = parseAppliedResult(evidence, changeId)
            if (matchesBackgroundSyncTarget(receipt, target)) return { result: null }
            const existing = parseAttempt(evidence, changeId)
            const attempt = matchesBackgroundSyncTarget(existing, target) ? existing : null
            if (
              attempt &&
              (attempt.pending.expectedUpdatedAt !== expectedUpdatedAt ||
                JSON.stringify(toOrderedData(attempt.pending.data)) !==
                  JSON.stringify(toOrderedData(data)))
            ) {
              return { result: null }
            }
            const {
              legacy: _legacy,
              legacyBaselineChanged: _legacyBaselineChanged,
              snapshotDigest: _snapshot,
              ...rest
            } = queued
            const pending: StagedChange = {
              ...rest,
              data: structuredClone(data),
              expectedUpdatedAt,
              ...(snapshotDigest && { snapshotDigest }),
              status: 'pending',
            }
            savePageAttempt(store, pending, Boolean(attempt))
            return {
              nextState: archived ? undefined : { pending, lastResult: null },
              nextBacklog: archived
                ? backlog.map((entry) =>
                    entry === archived ? { pending, lastResult: null } : entry,
                  )
                : undefined,
              result: pending,
            }
          },
          { evidenceKey: appliedResultKey(changeId), backlogTarget: target },
        )
        if (prepared && previousStage?.id === changeId) previousStage = prepared
        return Boolean(prepared)
      }),
    acknowledge: (config, changeId, updatedAt, write) =>
      enqueueStateOperation(async () => {
        const target = targetForConfig(config)
        return mutateState(
          (state, store, evidence, backlog) => {
            const attempt = parseAttempt(evidence, changeId)
            const writeReceipt = (operationVersion: number) => {
              const receipt: BackgroundSyncAppliedResult = {
                status: 'applied',
                changeId,
                ...target,
                updatedAt,
                operationVersion,
              }
              putAppliedReceipt(store, receipt)
              return receipt
            }
            const existingReceipt = parseAppliedResult(evidence, changeId)
            const trackedReceipt =
              attempt && matchesBackgroundSyncTarget(attempt, target)
                ? writeReceipt(attempt.pending.operationVersion)
                : matchesBackgroundSyncTarget(existingReceipt, target)
                  ? existingReceipt
                  : null
            if (write === true) {
              if (!trackedReceipt) return { result: 'missing' }
              if (attempt?.source === 'page')
                advanceRecoveryReceipt(store, attempt.pending, updatedAt)
            }
            const archived = backlog.find((entry) => entry.pending.id === changeId)
            if (archived) {
              if (!trackedReceipt) writeReceipt(archived.pending.operationVersion)
              return {
                nextBacklog: backlog.filter((entry) => entry !== archived),
                result: state.pending ? 'newer-pending' : 'acknowledged',
              }
            }
            const pending = state.pending
            if (pending?.id === changeId && matchesBackgroundSyncTarget(pending, target)) {
              const acknowledged = acknowledgeBackgroundSync(state, changeId, updatedAt)
              const lastResult: BackgroundSyncAppliedResult =
                write === 'recovery' || !trackedReceipt
                  ? {
                      status: 'applied',
                      changeId,
                      ...target,
                      updatedAt,
                      operationVersion: pending.operationVersion,
                      ...(pending.replacesRecoveryId && {
                        replacesRecoveryId: pending.replacesRecoveryId,
                      }),
                    }
                  : trackedReceipt
              if (pending.manualRecovery || (!trackedReceipt && pending.operations?.length)) {
                putAppliedReceipt(store, lastResult)
              }
              return {
                nextState: { ...acknowledged.state, lastResult },
                result: 'acknowledged',
              }
            }
            if (write === 'recovery' && trackedReceipt) {
              if (compareSyncTimestamps(updatedAt, trackedReceipt.updatedAt) > 0) {
                putAppliedReceipt(store, { ...trackedReceipt, updatedAt })
              }
              return { result: 'acknowledged' }
            }
            const preceding = [pending, ...backlog.map((entry) => entry.pending)]
              .filter((entry) => matchesBackgroundSyncTarget(entry, target))
              .flatMap((entry) => entry?.predecessors ?? [])
              .find((entry) => entry.changeId === changeId)
            if (preceding && !trackedReceipt) writeReceipt(preceding.operationVersion)
            if (pending && matchesBackgroundSyncTarget(pending, target)) {
              return { result: 'newer-pending' }
            }
            const lastResult = state.lastResult
            if (
              trackedReceipt ||
              preceding ||
              (lastResult?.status === 'applied' &&
                lastResult.changeId === changeId &&
                matchesBackgroundSyncTarget(lastResult, target))
            ) {
              return { result: 'acknowledged' }
            }
            if (pending || (lastResult && !matchesBackgroundSyncTarget(lastResult, target))) {
              return { result: 'mismatch' }
            }
            return { result: 'missing' }
          },
          { evidenceKey: appliedResultKey(changeId), backlogTarget: target },
        )
      }),
    settleAttempt: (config, changeId, outcome) =>
      enqueueStateOperation(() =>
        mutateState(
          (_state, store, evidence) => {
            const attempt = parseAttempt(evidence, changeId)
            if (
              attempt?.source === 'page' &&
              matchesBackgroundSyncTarget(attempt, targetForConfig(config))
            ) {
              const key = appliedResultKey(changeId)
              if (outcome === 'uncertain' || attempt.previousAttempt) {
                store.put({ ...attempt, status: 'uncertain' }, key)
              } else store.delete(key)
            }
            return { result: undefined }
          },
          { evidenceKey: appliedResultKey(changeId) },
        ),
      ),
    recordConflict: (config, changeId, updatedAt) =>
      enqueueStateOperation(async () => {
        const target = targetForConfig(config)
        return mutateState((state) => {
          const pending = state.pending
          if (
            !pending ||
            pending.id !== changeId ||
            !matchesBackgroundSyncTarget(pending, target) ||
            !Array.isArray(pending.operations) ||
            pending.operations.length !== 0
          ) {
            return { result: false }
          }

          return {
            nextState: {
              pending: { ...pending, status: 'conflict' },
              lastResult: {
                status: 'conflict',
                changeId: pending.id,
                supabaseUrl: pending.supabaseUrl,
                publishableKey: pending.publishableKey,
                updatedAt,
                operationVersion: pending.operationVersion,
              },
            },
            result: true,
          }
        })
      }),
    replacePending: (config, changeId, input) =>
      enqueueStateOperation(async () => {
        const target = targetForConfig(config)
        return mutateState((state) => {
          const pending = state.pending
          if (pending) {
            if (
              pending.id !== changeId ||
              !matchesBackgroundSyncTarget(pending, target) ||
              pending.manualRecovery ||
              !Array.isArray(pending.operations) ||
              pending.operations.length !== 0
            ) {
              return { result: null }
            }
          } else {
            const lastResult = state.lastResult
            if (
              lastResult?.status !== 'applied' ||
              lastResult.changeId !== changeId ||
              !matchesBackgroundSyncTarget(lastResult, target)
            ) {
              return { result: null }
            }
          }

          const replacementId = createChangeId()
          return {
            nextState: {
              pending: {
                id: replacementId,
                ...target,
                data: structuredClone(input.data),
                expectedUpdatedAt: input.expectedUpdatedAt,
                operationVersion: input.operationVersion,
                operations: [],
                status: 'pending',
                queuedAt: new Date().toISOString(),
              },
              lastResult: null,
            },
            result: replacementId,
          }
        })
      }),
    clearResult: (config, changeId) =>
      enqueueStateOperation(async () => {
        const target = targetForConfig(config)
        return mutateState(
          (state, _store, evidence) => {
            const result = state.lastResult
            const clearLatest =
              result?.changeId === changeId && matchesBackgroundSyncTarget(result, target)
            return {
              nextState: clearLatest ? { ...state, lastResult: null } : undefined,
              result:
                clearLatest ||
                matchesBackgroundSyncTarget(parseAppliedResult(evidence, changeId), target),
            }
          },
          { evidenceKey: appliedResultKey(changeId) },
        )
      }),
    clear: (config, pendingChangeId) =>
      enqueueStateOperation(async () => {
        if (
          !pendingChangeId &&
          (!config || matchesBackgroundSyncTarget(previousStage, targetForConfig(config)))
        ) {
          previousStage = null
        }
        if (!config) {
          await clearState(LEGACY_DATABASE)
          return clearState()
        }
        if (pendingChangeId === undefined) {
          await clearStateForConfig(config, undefined, LEGACY_DATABASE)
        }
        return clearStateForConfig(config, pendingChangeId)
      }),
  }
}

export function withBackgroundSyncLock<TResult>(
  mode: LockMode,
  operation: () => Promise<TResult>,
): Promise<TResult> {
  const locks = globalThis.navigator?.locks
  return locks ? locks.request(BACKGROUND_SYNC_TAG, { mode }, operation) : operation()
}

function coversPendingJournal(pending: StagedChange, previous: StagedChange): boolean {
  return Boolean(
    matchesBackgroundSyncTarget(previous, pending) &&
    previous.operations?.length &&
    previous.operations.every((operation, index) => {
      const current = pending.operations[index]
      return (
        current?.version === operation.version &&
        JSON.stringify(current.transition) === JSON.stringify(operation.transition)
      )
    }),
  )
}

function linkPredecessors(pending: StagedChange, previous: StagedChange) {
  if (!matchesBackgroundSyncTarget(previous, pending)) return
  const covered = pending.operations.filter(({ version }) => version <= previous.operationVersion)
  if (!covered.length) return
  const previousByVersion = new Map(
    previous.operations.map(({ version, transition }) => [version, JSON.stringify(transition)]),
  )
  if (
    !covered.every(
      ({ version, transition }) => previousByVersion.get(version) === JSON.stringify(transition),
    )
  )
    return

  const suffix = pending.operations.slice(covered.length)
  const canAdvance =
    pending.expectedUpdatedAt === previous.expectedUpdatedAt &&
    JSON.stringify(toOrderedData(replayChecklistOperations(previous.data, suffix).merged)) ===
      JSON.stringify(toOrderedData(pending.data))
  pending.predecessors = [
    ...(previous.predecessors ?? [])
      .filter(({ operationVersion }) => operationVersion >= covered[0].version)
      .map((entry) => ({ ...entry, canAdvance: entry.canAdvance && canAdvance })),
    {
      changeId: previous.id,
      operationVersion: previous.operationVersion,
      canAdvance,
      expectedUpdatedAt: previous.expectedUpdatedAt,
      ...(previous.snapshotDigest && { snapshotDigest: previous.snapshotDigest }),
    },
  ]
}

export async function getBackgroundSnapshotDigest(data: ChecklistData) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle) return undefined
  const encoded = new TextEncoder().encode(JSON.stringify(toOrderedData(data)))
  const digest = await subtle.digest('SHA-256', encoded)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function subscribeToResults(listener: () => void): () => void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return () => undefined
  }

  const handleMessage = (event: MessageEvent) => {
    if (event.data?.type === 'flowboard-background-sync-result') listener()
  }
  navigator.serviceWorker.addEventListener('message', handleMessage)
  return () => navigator.serviceWorker.removeEventListener('message', handleMessage)
}

function createStateOperationQueue() {
  let tail = Promise.resolve()

  return function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = tail.then(operation)
    tail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}

async function detectBackgroundSyncRegistration(): Promise<BackgroundSyncRegistrationState> {
  try {
    const registration = await getSyncRegistration()
    return registration.sync ? 'ready' : 'unsupported'
  } catch {
    return 'blocked'
  }
}

async function getSyncRegistration(): Promise<
  ServiceWorkerRegistration & { sync?: { register: (tag: string) => Promise<void> } }
> {
  return (await registerAppServiceWorker()) as ServiceWorkerRegistration & {
    sync?: { register: (tag: string) => Promise<void> }
  }
}

function createChangeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function openDatabase(databaseName = BACKGROUND_SYNC_DB_NAME): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, BACKGROUND_SYNC_DB_VERSION)
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(BACKGROUND_SYNC_STATE_STORE)) {
        request.result.createObjectStore(BACKGROUND_SYNC_STATE_STORE)
      }
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function appliedResultKey(changeId: string): IDBValidKey {
  return [BACKGROUND_SYNC_APPLIED_KEY_PREFIX, changeId]
}

function putAppliedReceipt(store: IDBObjectStore, receipt: BackgroundSyncAppliedResult) {
  store.put(receipt, appliedResultKey(receipt.changeId))
  if (receipt.replacesRecoveryId) store.put(receipt, appliedResultKey(receipt.replacesRecoveryId))
}

function advanceRecoveryReceipt(store: IDBObjectStore, pending: StagedChange, updatedAt: string) {
  const { recoveryBaseId, expectedUpdatedAt } = pending
  if (!recoveryBaseId || !expectedUpdatedAt) return
  const lookup = store.get(appliedResultKey(recoveryBaseId))
  lookup.onsuccess = () => {
    const receipt = parseAppliedResult(lookup.result, recoveryBaseId, true)
    if (
      receipt &&
      matchesBackgroundSyncTarget(receipt, pending) &&
      compareSyncTimestamps(receipt.replayedAt ?? receipt.updatedAt, expectedUpdatedAt) === 0 &&
      compareSyncTimestamps(updatedAt, expectedUpdatedAt) > 0
    ) {
      putAppliedReceipt(store, { ...receipt, replayedAt: updatedAt })
    }
  }
}

export function findRecoveryReceipt(
  results: Iterable<BackgroundSyncAppliedResult> = [],
  changeId: string,
  target: BackgroundSyncTarget,
) {
  for (const receipt of results) {
    if (
      (receipt.changeId === changeId || receipt.replacesRecoveryId === changeId) &&
      matchesBackgroundSyncTarget(receipt, target)
    ) {
      return receipt
    }
  }
}

function backlogKey(target: BackgroundSyncTarget): IDBValidKey {
  return [BACKGROUND_SYNC_BACKLOG_KEY_PREFIX, target.supabaseUrl, target.publishableKey]
}

function matchingBatchResult(result: BackgroundSyncResult | null, pending: StagedChange) {
  return result?.changeId === pending.id &&
    result.operationVersion === pending.operationVersion &&
    matchesBackgroundSyncTarget(result, pending)
    ? result
    : null
}

function isRecoveryFor(pending: StagedChange, changeId: string, target: BackgroundSyncTarget) {
  return (
    !pending.operations.length &&
    matchesBackgroundSyncTarget(pending, target) &&
    (pending.id === changeId || (pending.manualRecovery && pending.replacesRecoveryId === changeId))
  )
}

function readBacklog(
  entries: unknown,
  parked: unknown,
  target: BackgroundSyncTarget,
): BacklogEntry[] {
  const matchesTarget = (entry: BacklogEntry) =>
    entry?.pending &&
    typeof entry.pending.id === 'string' &&
    Array.isArray(entry.pending.operations) &&
    matchesBackgroundSyncTarget(entry.pending, target)
  const backlog = Array.isArray(entries) ? (entries as BacklogEntry[]).filter(matchesTarget) : []
  const legacy = parked as BacklogEntry | undefined
  return legacy &&
    matchesTarget(legacy) &&
    !backlog.some(({ pending }) => pending.id === legacy.pending.id)
    ? [legacy, ...backlog]
    : backlog
}

function trackBatches(changeIds: Set<string>, batches: readonly StagedChange[]) {
  for (const batch of batches) {
    changeIds.add(batch.id)
    if (batch.recoveryBaseId) changeIds.add(batch.recoveryBaseId)
    for (const { changeId } of batch.predecessors ?? []) changeIds.add(changeId)
  }
}

function savePageAttempt(store: IDBObjectStore, pending: StagedChange, previousAttempt = false) {
  const { id: changeId, supabaseUrl, publishableKey } = pending
  store.put(
    {
      status: 'in-flight',
      changeId,
      supabaseUrl,
      publishableKey,
      pending,
      source: 'page',
      ...(previousAttempt && { previousAttempt }),
    } satisfies BackgroundSyncAttempt,
    appliedResultKey(changeId),
  )
}

function parseAppliedResult(
  value: unknown,
  changeId: string,
  allowRecoverySuccessor = false,
): BackgroundSyncAppliedResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const result = value as BackgroundSyncAppliedResult
  return result.status === 'applied' &&
    typeof result.changeId === 'string' &&
    (result.changeId === changeId ||
      (allowRecoverySuccessor && result.replacesRecoveryId === changeId)) &&
    typeof result.supabaseUrl === 'string' &&
    typeof result.publishableKey === 'string' &&
    isValidBackgroundSyncTimestamp(result.updatedAt) &&
    (result.replacesRecoveryId === undefined || typeof result.replacesRecoveryId === 'string') &&
    (result.replayedAt === undefined || isValidBackgroundSyncTimestamp(result.replayedAt)) &&
    Number.isSafeInteger(result.operationVersion) &&
    result.operationVersion >= 0
    ? result
    : null
}

function parseAttempt(value: unknown, changeId: string): BackgroundSyncAttempt | null {
  if (!value || typeof value !== 'object') return null
  const attempt = value as BackgroundSyncAttempt
  return (attempt.status === 'in-flight' || attempt.status === 'uncertain') &&
    attempt.changeId === changeId &&
    typeof attempt.supabaseUrl === 'string' &&
    typeof attempt.publishableKey === 'string' &&
    attempt.pending?.id === changeId
    ? attempt
    : null
}

function retainAppliedReceipt(
  store: IDBObjectStore,
  result: BackgroundSyncStoredState['lastResult'],
) {
  if (typeof result?.changeId !== 'string') return
  const applied = parseAppliedResult(result, result.changeId)
  if (!applied) return
  const key = appliedResultKey(applied.changeId)
  const existing = store.get(key)
  existing.onsuccess = () => {
    if (!parseAppliedResult(existing.result, applied.changeId, true)) store.put(applied, key)
  }
}

async function loadState(
  changeIds: readonly string[] = [],
  config?: SupabaseConfig,
): Promise<BackgroundSyncStoredState> {
  if (typeof globalThis.indexedDB === 'undefined') return normalizeBackgroundSyncState(null)
  const current = await readState(changeIds, config)
  if (!config) return current

  const target = targetForConfig(config)
  const trackedIds = new Set(changeIds)
  if (current.pending && matchesBackgroundSyncTarget(current.pending, target)) {
    trackBatches(trackedIds, [current.pending])
  }
  trackBatches(trackedIds, current.backlog ?? [])
  const legacy = await readState([...trackedIds], config, LEGACY_DATABASE)
  const pending = legacy.pending
  const lastResult = legacy.lastResult
  const candidate = pending && matchesBackgroundSyncTarget(pending, target) ? pending : null
  if (candidate) trackBatches(trackedIds, [candidate])

  const legacyReceipts = new Map<string, BackgroundSyncAppliedResult>()
  const latestApplied = lastResult && parseAppliedResult(lastResult, lastResult.changeId)
  for (const receipt of [...(legacy.appliedResults ?? []), latestApplied]) {
    if (
      receipt &&
      trackedIds.has(receipt.changeId) &&
      matchesBackgroundSyncTarget(receipt, target)
    ) {
      legacyReceipts.set(receipt.changeId, receipt)
    }
  }
  const importKey =
    candidate && (!current.pending || candidate.operations?.length)
      ? [LEGACY_IMPORT_KEY_PREFIX, candidate.id]
      : undefined
  const hasArchivedRecovery =
    !current.pending && current.backlog?.some(({ operations }) => !operations.length)
  if (!importKey && !legacyReceipts.size && !hasArchivedRecovery) return current

  await mutateState(
    (state, store, imported, backlog) => {
      for (const receipt of legacyReceipts.values()) retainAppliedReceipt(store, receipt)

      let nextState: BackgroundSyncStoredState | undefined
      let nextBacklog = backlog
      if (
        candidate &&
        importKey &&
        !imported &&
        (!state.pending || (candidate.operations?.length && state.pending.id !== candidate.id)) &&
        !backlog.some((entry) => entry.pending.id === candidate.id)
      ) {
        const legacyBaselineChanged =
          latestApplied &&
          latestApplied.changeId !== candidate.id &&
          matchesBackgroundSyncTarget(latestApplied, candidate) &&
          latestApplied.updatedAt === candidate.expectedUpdatedAt
        const importedBatch: BacklogEntry = {
          pending: {
            ...candidate,
            legacy: true,
            ...(legacyBaselineChanged && { legacyBaselineChanged: true }),
          },
          lastResult: matchingBatchResult(lastResult, candidate),
        }
        if (state.pending || (!candidate.operations.length && backlog.length)) {
          nextBacklog = [...backlog, importedBatch]
        } else nextState = importedBatch
        store.put(true, importKey)
      }
      const recovered = (nextState ?? state).pending
      if (recovered) {
        const applied = legacyReceipts.get(recovered.id)
        if (applied && matchingBatchResult(applied, recovered)) {
          nextState = { pending: null, lastResult: applied }
        }
      }
      const remaining = nextBacklog.filter(({ pending }) => {
        const applied = legacyReceipts.get(pending.id)
        return !matchingBatchResult(applied ?? null, pending)
      })
      if (
        remaining.length &&
        !(nextState ?? state).pending &&
        remaining.every(({ pending }) => !pending.operations.length)
      ) {
        nextState = remaining.shift()
      }
      return {
        nextState,
        nextBacklog:
          nextBacklog !== backlog || remaining.length !== backlog.length ? remaining : undefined,
        result: undefined,
      }
    },
    { evidenceKey: importKey, backlogTarget: target },
  )

  return readState([...trackedIds], config)
}

async function readState(
  changeIds: readonly string[] = [],
  config?: SupabaseConfig,
  databaseName?: string,
): Promise<BackgroundSyncStoredState> {
  const target = config && targetForConfig(config)
  const database = await openDatabase(databaseName)
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(BACKGROUND_SYNC_STATE_STORE)
    const store = transaction.objectStore(BACKGROUND_SYNC_STATE_STORE)
    const readArchived = target && databaseName === undefined
    const parked = readArchived ? store.get(PARKED_LEGACY_KEY) : undefined
    const archived = readArchived ? store.get(backlogKey(target)) : undefined
    const request = store.get(BACKGROUND_SYNC_STATE_KEY)
    let state: BackgroundSyncStoredState
    let backlog: BacklogEntry[] = []
    const receipts = new Map<string, IDBRequest>()
    request.onsuccess = () => {
      try {
        state = normalizeBackgroundSyncState<ChecklistData, ChecklistPendingOperation>(
          request.result,
        )
      } catch (error) {
        reject(error)
        transaction.abort()
        return
      }
      const trackedIds = new Set(changeIds)
      if (target) {
        if (state.pending && matchesBackgroundSyncTarget(state.pending, target)) {
          trackBatches(trackedIds, [state.pending])
        }
        backlog = readBacklog(archived?.result, parked?.result, target)
        trackBatches(
          trackedIds,
          backlog.map(({ pending }) => pending),
        )
      }
      for (const changeId of trackedIds)
        receipts.set(changeId, store.get(appliedResultKey(changeId)))
    }
    transaction.oncomplete = () => {
      try {
        const appliedResults = new Map<string, BackgroundSyncAppliedResult>()
        const inFlightChangeIds: string[] = []
        const uncertainChanges: StagedChange[] = []
        for (const [changeId, request] of receipts) {
          const value: unknown = request.result
          const applied = parseAppliedResult(value, changeId, !databaseName)
          if (applied) {
            if (!target || matchesBackgroundSyncTarget(applied, target))
              appliedResults.set(applied.changeId, applied)
            continue
          }
          const attempt = parseAttempt(value, changeId)
          if (attempt && (!target || matchesBackgroundSyncTarget(attempt, target))) {
            if (attempt.status === 'in-flight') inFlightChangeIds.push(changeId)
            uncertainChanges.push(attempt.pending)
          }
        }
        const backlogResults = backlog.flatMap(({ pending, lastResult }) => {
          const result = matchingBatchResult(lastResult, pending)
          return result && result.status !== 'applied' ? [result] : []
        })
        resolve({
          ...state,
          ...(backlog.length ? { backlog: backlog.map(({ pending }) => pending) } : {}),
          ...(backlogResults.length ? { backlogResults } : {}),
          ...(appliedResults.size ? { appliedResults: [...appliedResults.values()] } : {}),
          ...(inFlightChangeIds.length ? { inFlightChangeIds } : {}),
          ...(uncertainChanges.length ? { uncertainChanges } : {}),
        })
      } catch (error) {
        reject(error)
      }
    }
    transaction.onabort = () => reject(transaction.error)
    database.close()
  })
}

async function mutateState<TResult>(
  mutate: (
    state: BackgroundSyncStoredState,
    store: IDBObjectStore,
    evidence: unknown,
    backlog: BacklogEntry[],
  ) => {
    nextState?: BackgroundSyncStoredState
    nextBacklog?: BacklogEntry[]
    discardLastResult?: boolean
    result: TResult
  },
  {
    evidenceKey,
    backlogTarget,
    databaseName,
  }: {
    evidenceKey?: IDBValidKey
    backlogTarget?:
      BackgroundSyncTarget | ((state: BackgroundSyncStoredState) => BackgroundSyncTarget)
    databaseName?: string
  } = {},
): Promise<TResult> {
  const database = await openDatabase(databaseName)
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(BACKGROUND_SYNC_STATE_STORE, 'readwrite')
    const store = transaction.objectStore(BACKGROUND_SYNC_STATE_STORE)
    const evidence = evidenceKey === undefined ? null : store.get(evidenceKey)
    const parked = backlogTarget ? store.get(PARKED_LEGACY_KEY) : undefined
    const request = store.get(BACKGROUND_SYNC_STATE_KEY)
    let result: TResult
    request.onsuccess = () => {
      const state = normalizeBackgroundSyncState<ChecklistData, ChecklistPendingOperation>(
        request.result,
      )
      const target = typeof backlogTarget === 'function' ? backlogTarget(state) : backlogTarget
      const apply = (archived?: IDBRequest<unknown>) => {
        const mutation = mutate(
          state,
          store,
          evidence?.result,
          target ? readBacklog(archived?.result, parked?.result, target) : [],
        )
        result = mutation.result
        if (target && mutation.nextBacklog) {
          if (mutation.nextBacklog.length) store.put(mutation.nextBacklog, backlogKey(target))
          else store.delete(backlogKey(target))
          if (matchesBackgroundSyncTarget(parked?.result?.pending ?? null, target)) {
            store.delete(PARKED_LEGACY_KEY)
          }
        }
        if (mutation.nextState) {
          if (!mutation.discardLastResult && state.lastResult !== mutation.nextState.lastResult) {
            retainAppliedReceipt(store, state.lastResult)
          }
          store.put(mutation.nextState, BACKGROUND_SYNC_STATE_KEY)
        }
      }
      if (target) {
        const archived = store.get(backlogKey(target))
        archived.onsuccess = () => apply(archived)
      } else apply()
    }
    request.onerror = () => reject(request.error)
    transaction.oncomplete = () => resolve(result)
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
    database.close()
  })
}

function targetForConfig(config: SupabaseConfig) {
  return {
    supabaseUrl: resolveSupabaseUrl(config.projectId),
    publishableKey: config.anonKey,
  }
}

async function clearState(databaseName?: string): Promise<void> {
  const database = await openDatabase(databaseName)
  await new Promise<void>((resolve, reject) => {
    const transaction = database.transaction(BACKGROUND_SYNC_STATE_STORE, 'readwrite')
    transaction.objectStore(BACKGROUND_SYNC_STATE_STORE).clear()
    transaction.oncomplete = () => resolve()
    transaction.onerror = () => reject(transaction.error)
    transaction.onabort = () => reject(transaction.error)
  })
  database.close()
}

async function clearStateForConfig(
  config: SupabaseConfig,
  pendingChangeId?: string,
  databaseName?: string,
): Promise<void> {
  const target = targetForConfig(config)
  await mutateState(
    (state, store) => {
      if (pendingChangeId === undefined) {
        const receipts = store.openCursor(
          IDBKeyRange.lowerBound([BACKGROUND_SYNC_APPLIED_KEY_PREFIX]),
        )
        receipts.onsuccess = () => {
          const cursor = receipts.result
          if (
            !cursor ||
            !Array.isArray(cursor.key) ||
            cursor.key[0] !== BACKGROUND_SYNC_APPLIED_KEY_PREFIX
          )
            return
          if (matchesBackgroundSyncTarget(cursor.value, target)) cursor.delete()
          cursor.continue()
        }
      }
      const clearPending =
        matchesBackgroundSyncTarget(state.pending, target) &&
        (pendingChangeId === undefined || state.pending?.id === pendingChangeId)
      const clearLatest =
        matchesBackgroundSyncTarget(state.lastResult, target) &&
        (pendingChangeId === undefined || state.lastResult?.changeId === pendingChangeId)
      return {
        nextState:
          clearPending || clearLatest
            ? {
                pending: clearPending ? null : state.pending,
                lastResult: clearLatest ? null : state.lastResult,
              }
            : undefined,
        ...(pendingChangeId === undefined && databaseName === undefined && { nextBacklog: [] }),
        discardLastResult: pendingChangeId === undefined,
        result: undefined,
      }
    },
    {
      ...(pendingChangeId === undefined && databaseName === undefined && { backlogTarget: target }),
      databaseName,
    },
  )
}
