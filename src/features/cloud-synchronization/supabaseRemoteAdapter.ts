import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { ChecklistData } from '../../shared/data/checklistData'
import { parseChecklistData } from '../../shared/data/dataParsing'
import i18n from '../../shared/i18n/index'
import type { CloudPushResult, SupabaseConfig, ValidateResult } from './cloudSyncContracts'
import { resolveSupabaseUrl } from './supabase'
import { parseBackgroundSyncResponse, parseBackgroundSyncTimestamp } from './backgroundSyncProtocol'

const SYNC_TABLE = 'sync_data'

let client: SupabaseClient | null = null
let cachedConfig: SupabaseConfig | null = null

function getSupabaseClient(config: SupabaseConfig): SupabaseClient {
  if (
    !client ||
    cachedConfig?.projectId !== config.projectId ||
    cachedConfig?.anonKey !== config.anonKey
  ) {
    client = createClient(resolveSupabaseUrl(config.projectId), config.anonKey)
    cachedConfig = config
  }
  return client
}

export function resetClient(): void {
  client = null
  cachedConfig = null
}

export function subscribeToChanges(
  config: SupabaseConfig,
  onChange: () => void,
): (() => void) | null {
  const supabaseClient = getSupabaseClient(config)

  const channel = supabaseClient
    .channel('sync_realtime')
    .on('postgres_changes', { event: '*', schema: 'public', table: SYNC_TABLE }, () => {
      onChange()
    })
    .subscribe()

  return () => {
    supabaseClient.removeChannel(channel)
  }
}

export class SyncError extends Error {
  code: string
  constructor(message: string, code: string) {
    super(message)
    this.code = code
  }
}

function classifySyncError(error: unknown): string {
  if (!(error instanceof SyncError)) return i18n.t('sync.failed')

  const errorMessage = error.message.toLowerCase()

  if (errorMessage.includes('column') && errorMessage.includes('does not exist'))
    return i18n.t('sync.tableSchema')
  if (errorMessage.includes('relation') && errorMessage.includes('does not exist'))
    return i18n.t('sync.tableMissing')

  if (errorMessage.includes('permission denied') || error.code === '42501')
    return i18n.t('sync.permission')
  if (errorMessage.includes('invalid api key') || error.code === '28P01')
    return i18n.t('sync.invalidKey')
  if (errorMessage.includes('failed to fetch') || !error.code) return i18n.t('sync.network')

  if (error.code === 'INVALID_DATA') return i18n.t('sync.invalidCloudData')

  return i18n.t('sync.retry')
}

export async function validateConfig(projectUrl: string, anonKey: string): Promise<ValidateResult> {
  try {
    const url = resolveSupabaseUrl(projectUrl)
    const supabaseClient = createClient(url, anonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        storageKey: `flowboard-cloud-validate-${projectUrl}`,
      },
    })
    const { error } = await supabaseClient.rpc('pull_sync').maybeSingle()
    if (!error) return { ok: true }
    if (error.message?.includes('Invalid API key') || error.code === '28P01') {
      return { ok: false, reason: 'auth', detail: error.message }
    }
    if (!error.code || error.message?.includes('Failed to fetch')) {
      return { ok: false, reason: 'network', detail: error.message }
    }
    if (error.code === '42P01') {
      return { ok: false, reason: 'table_missing', detail: error.message }
    }
    if (error.code === '42501') {
      return { ok: false, reason: 'table_permission', detail: error.message }
    }
    if (error.code === 'PGRST301') {
      return { ok: false, reason: 'auth', detail: error.message }
    }
    if (['42703', '42883', 'PGRST202', 'PGRST204', 'PGRST205'].includes(error.code)) {
      return { ok: false, reason: 'table_schema', detail: error.message }
    }
    return { ok: false, reason: 'unknown', detail: error.message }
  } catch (error) {
    return {
      ok: false,
      reason: 'network',
      detail: error instanceof Error ? error.message : undefined,
    }
  }
}

export async function detectConditionalWriteCapability(config: SupabaseConfig): Promise<boolean> {
  const supabaseClient = getSupabaseClient(config)
  const { data, error } = await supabaseClient.rpc('flowboard_sync_capabilities')
  if (error) {
    if (error.code === '42883' || error.code === 'PGRST202') return false
    throw new SyncError(
      i18n.t('sync.capabilityCheckFailed', { message: error.message }),
      error.code ?? 'CAPABILITY_ERROR',
    )
  }
  return Array.isArray(data) && data.includes('conditional_write_v1')
}

export async function pushData(
  config: SupabaseConfig,
  data: Record<string, unknown>,
  options?: { expectedUpdatedAt: string | null; signal?: AbortSignal },
): Promise<CloudPushResult> {
  const supabaseClient = getSupabaseClient(config)
  const request = options
    ? supabaseClient.rpc('upsert_sync_if_unchanged', {
        p_data: JSON.stringify(data, null, 2),
        p_expected_updated_at: options.expectedUpdatedAt,
      })
    : supabaseClient.rpc('upsert_sync', {
        p_data: JSON.stringify(data, null, 2),
      })
  const { data: result, error } = await (options?.signal
    ? request.abortSignal(options.signal)
    : request)

  if (error) {
    throw new SyncError(
      i18n.t('sync.pushFailed', { message: error.message }),
      error.code ?? 'PUSH_ERROR',
    )
  }

  if (!options && typeof result === 'string') {
    const updatedAt = parseBackgroundSyncTimestamp(result)
    if (updatedAt) return { outcome: 'applied', updatedAt }
    throw new SyncError(i18n.t('sync.pushInvalid'), 'INVALID_DATA')
  }

  if (options) {
    const parsed = parseBackgroundSyncResponse(result)
    if (parsed) return { outcome: parsed.status, updatedAt: parsed.updatedAt }
    const row = Array.isArray(result) ? result[0] : result
    if (
      row &&
      typeof row === 'object' &&
      'outcome' in row &&
      (row.outcome === 'applied' || row.outcome === 'conflict') &&
      'updated_at' in row
    ) {
      throw new SyncError(i18n.t('sync.pushInvalid'), 'INVALID_DATA')
    }
  }

  throw new SyncError(i18n.t('sync.pushInvalid'), 'PUSH_ERROR')
}

export async function pullData(
  config: SupabaseConfig,
): Promise<{ data: ChecklistData; updatedAt: string } | null> {
  const supabaseClient = getSupabaseClient(config)
  const { data: row, error } = await supabaseClient
    .rpc('pull_sync')
    .maybeSingle<{ data: string; updated_at: string }>()

  if (error) {
    if (error.code === 'PGRST116') {
      return null
    }
    throw new SyncError(i18n.t('sync.pullFailed', { message: error.message }), 'PULL_ERROR')
  }

  if (!row) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(row.data)
  } catch {
    throw new SyncError(i18n.t('sync.cloudDataInvalid'), 'INVALID_DATA')
  }

  const checklist = parseChecklistData(parsed)
  if (!checklist) {
    throw new SyncError(i18n.t('sync.cloudDataInvalid'), 'INVALID_DATA')
  }

  const updatedAt = parseBackgroundSyncTimestamp(row.updated_at)
  if (!updatedAt) {
    throw new SyncError(i18n.t('sync.missingUpdatedAt'), 'INVALID_DATA')
  }

  return {
    data: checklist,
    updatedAt,
  }
}

export function createSupabaseRemoteAdapter() {
  return {
    validate: validateConfig,
    supportsConditionalWrite: detectConditionalWriteCapability,
    pull: pullData,
    push: pushData,
    subscribe: subscribeToChanges,
    reset: resetClient,
    classifyError: classifySyncError,
    isRetryableError: (error: unknown) => {
      if (error instanceof SyncError && error.code === 'INVALID_DATA') return false
      const message = error instanceof Error ? error.message.toLowerCase() : String(error)
      return ![
        'invalid api key',
        'permission denied',
        'does not exist',
        'invalid cloud data',
        'invalid_data',
      ].some((marker) => message.includes(marker))
    },
  }
}
