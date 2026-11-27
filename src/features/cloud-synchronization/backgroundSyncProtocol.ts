export const BACKGROUND_SYNC_PROTOCOL_VERSION = 1 as const
export const BACKGROUND_SYNC_DB_NAME = 'flowboard-background-v2'
export const BACKGROUND_SYNC_DB_VERSION = 1
export const BACKGROUND_SYNC_STATE_STORE = 'sync'
export const BACKGROUND_SYNC_STATE_KEY = 'current'
export const BACKGROUND_SYNC_TAG = 'flowboard-cloud-sync'
export const BACKGROUND_SYNC_APPLIED_KEY_PREFIX = 'applied'
export const BACKGROUND_SYNC_BACKLOG_KEY_PREFIX = 'backlog'
export const CLOUD_SYNC_REQUEST_TIMEOUT = 30_000

const SYNC_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/

type BackgroundSyncChangeStatus = 'pending' | 'conflict'
type BackgroundSyncResultStatus = 'applied' | 'conflict' | 'error'

interface BackgroundSyncPredecessor {
  changeId: string
  operationVersion: number
  canAdvance: boolean
  expectedUpdatedAt?: string | null
  snapshotDigest?: string
}

export interface BackgroundSyncPendingChange<TData = unknown, TOperation = unknown> {
  id: string
  supabaseUrl: string
  publishableKey: string
  data: TData
  expectedUpdatedAt: string | null
  operationVersion: number
  operations: TOperation[]
  predecessors?: BackgroundSyncPredecessor[]
  snapshotDigest?: string
  legacy?: true
  legacyBaselineChanged?: true
  manualRecovery?: true
  replacesRecoveryId?: string
  recoveryBaseId?: string
  status: BackgroundSyncChangeStatus
  queuedAt: string
}

export interface BackgroundSyncResult {
  status: BackgroundSyncResultStatus
  changeId: string
  supabaseUrl?: string
  publishableKey?: string
  updatedAt: string | null
  operationVersion: number
}

export type BackgroundSyncAppliedResult = BackgroundSyncResult & {
  status: 'applied'
  updatedAt: string
  replacesRecoveryId?: string
  replayedAt?: string
}

export interface BackgroundSyncOutcome {
  status: BackgroundSyncResultStatus
  updatedAt: string | null
}

export interface BackgroundSyncStoredState<TData = unknown, TOperation = unknown> {
  pending: BackgroundSyncPendingChange<TData, TOperation> | null
  lastResult: BackgroundSyncResult | null
}

export interface BackgroundSyncCompletedChange {
  id: string
  supabaseUrl: string
  publishableKey: string
  operationVersion: number
}

export interface BackgroundSyncConditionalResult {
  status: Exclude<BackgroundSyncResultStatus, 'error'>
  updatedAt: string | null
}

function createEmptyBackgroundSyncState<
  TData = unknown,
  TOperation = unknown,
>(): BackgroundSyncStoredState<TData, TOperation> {
  return {
    pending: null,
    lastResult: null,
  }
}

export function normalizeBackgroundSyncState<TData = unknown, TOperation = unknown>(
  value: unknown,
): BackgroundSyncStoredState<TData, TOperation> {
  if (value === null || value === undefined) return createEmptyBackgroundSyncState()
  if (!isRecord(value)) throw new Error('BACKGROUND_SYNC_INVALID_STATE')
  const state = value as Partial<BackgroundSyncStoredState<TData, TOperation>>
  if (
    (state.pending !== null && state.pending !== undefined && !isRecord(state.pending)) ||
    (state.lastResult !== null && state.lastResult !== undefined && !isRecord(state.lastResult))
  ) {
    throw new Error('BACKGROUND_SYNC_INVALID_STATE')
  }
  return {
    pending: state.pending ?? null,
    lastResult: state.lastResult ?? null,
  }
}

export function parseBackgroundSyncResponse(
  value: unknown,
): BackgroundSyncConditionalResult | null {
  const row = Array.isArray(value) ? value[0] : value
  if (!isRecord(row) || !('outcome' in row) || !('updated_at' in row)) return null
  if (row.outcome !== 'applied' && row.outcome !== 'conflict') return null

  if (row.outcome === 'conflict' && row.updated_at === null) {
    return { status: 'conflict', updatedAt: null }
  }

  const updatedAt = parseBackgroundSyncTimestamp(row.updated_at)
  if (!updatedAt) return null
  return { status: row.outcome, updatedAt }
}

export function parseBackgroundSyncTimestamp(value: unknown): string | null {
  return isValidBackgroundSyncTimestamp(value) ? value : null
}

export function isValidBackgroundSyncTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false

  const match = SYNC_TIMESTAMP_PATTERN.exec(value)
  if (!match) return false

  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , offset] = match
  const year = Number(yearText)
  const month = Number(monthText)
  const day = Number(dayText)
  const hour = Number(hourText)
  const minute = Number(minuteText)
  const second = Number(secondText)
  const daysInMonth =
    month === 2
      ? year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
        ? 29
        : 28
      : [4, 6, 9, 11].includes(month)
        ? 30
        : 31

  if (
    year === 0 ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > daysInMonth ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false
  }

  if (offset !== 'Z') {
    const offsetDigits = offset.slice(1).replace(':', '')
    const offsetHours = Number(offsetDigits.slice(0, 2))
    const offsetMinutes = offsetDigits.length > 2 ? Number(offsetDigits.slice(2)) : 0
    if (offsetHours > 15 || offsetMinutes > 59) return false
  }

  return Number.isFinite(Date.parse(value))
}

function getSyncTimestampParts(value: string): [milliseconds: number, microseconds: number] {
  const timestamp = value.trim()
  const match = SYNC_TIMESTAMP_PATTERN.exec(timestamp)
  if (!match) return [Date.parse(timestamp), 0]

  const fraction = (match[7] ?? '').padEnd(6, '0')
  const offset = match[8]
  const offsetDigits = offset.slice(1).replace(':', '').padEnd(4, '0')
  const zone =
    offset === 'Z' ? offset : `${offset[0]}${offsetDigits.slice(0, 2)}:${offsetDigits.slice(2)}`
  const seconds = timestamp.slice(0, 19).replace(' ', 'T')
  return [Date.parse(`${seconds}.${fraction.slice(0, 3)}${zone}`), Number(fraction.slice(3))]
}

export function compareSyncTimestamps(left: string, right: string): number {
  const [leftMilliseconds, leftMicroseconds] = getSyncTimestampParts(left)
  const [rightMilliseconds, rightMicroseconds] = getSyncTimestampParts(right)
  const difference = leftMilliseconds - rightMilliseconds
  return difference === 0 ? leftMicroseconds - rightMicroseconds : difference
}

export function mergeBackgroundSyncResult<TData, TOperation>(
  state: BackgroundSyncStoredState<TData, TOperation>,
  completed: BackgroundSyncCompletedChange,
  result: BackgroundSyncOutcome,
): BackgroundSyncStoredState<TData, TOperation> {
  const current = state.pending
  if (!current) return state

  if (current.id !== completed.id || !matchesBackgroundSyncTarget(current, completed)) return state
  if (
    current.status === 'conflict' &&
    Array.isArray(current.operations) &&
    current.operations.length === 0
  ) {
    return state
  }

  const next: BackgroundSyncStoredState<TData, TOperation> = {
    pending: current,
    lastResult: {
      ...result,
      changeId: completed.id,
      supabaseUrl: completed.supabaseUrl,
      publishableKey: completed.publishableKey,
      operationVersion: completed.operationVersion,
    },
  }

  if (result.status === 'applied') next.pending = null
  if (result.status === 'conflict') next.pending = { ...current, status: 'conflict' }

  return next
}

export function acknowledgeBackgroundSync<TData, TOperation>(
  state: BackgroundSyncStoredState<TData, TOperation>,
  changeId: string,
  _updatedAt: string,
): { state: BackgroundSyncStoredState<TData, TOperation>; hasPendingChange: boolean } {
  if (!state.pending) return { state: { ...state, lastResult: null }, hasPendingChange: false }
  if (state.pending.id === changeId) {
    return { state: { pending: null, lastResult: null }, hasPendingChange: false }
  }

  return {
    state,
    hasPendingChange: true,
  }
}

export function matchesBackgroundSyncTarget(
  value: { supabaseUrl?: string; publishableKey?: string } | null,
  target: { supabaseUrl: string; publishableKey: string },
): boolean {
  return value?.supabaseUrl === target.supabaseUrl && value.publishableKey === target.publishableKey
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
