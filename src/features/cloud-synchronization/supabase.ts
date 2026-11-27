import { removeStorageKey } from '../../shared/platform/storage/storageKey'
import type { CloudSyncCursor, SupabaseConfig } from './cloudSyncContracts'

const CONFIG_KEY = 'flowboard-cloud-config'
const SYNC_STATE_KEY = 'flowboard-cloud-sync-state'

function parseSupabaseConfig(raw: string): SupabaseConfig | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const value = parsed as Record<string, unknown>
    if (
      typeof value.projectId !== 'string' ||
      !value.projectId.trim() ||
      typeof value.anonKey !== 'string' ||
      !value.anonKey.trim()
    ) {
      return null
    }
    return { projectId: value.projectId, anonKey: value.anonKey }
  } catch {
    return null
  }
}

function parseStoredTimestamp(raw: string): string | null {
  const value = raw.trim()
  return value && !Number.isNaN(Date.parse(value)) ? raw : null
}

function normalizedProjectUrl(projectId: string): string | null {
  try {
    return resolveSupabaseUrl(projectId)
  } catch {
    return projectId.trim() || null
  }
}

export function isSameSupabaseProject(left: string, right: string): boolean {
  return normalizedProjectUrl(left) === normalizedProjectUrl(right)
}

function parseCloudSyncCursor(raw: string): CloudSyncCursor | null {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return null
    const value = parsed as Record<string, unknown>
    if (
      typeof value.projectId !== 'string' ||
      !value.projectId.trim() ||
      (value.lastSeenAt !== null &&
        (typeof value.lastSeenAt !== 'string' ||
          parseStoredTimestamp(value.lastSeenAt) === null)) ||
      (value.lastSuccessfulSyncAt !== null &&
        (typeof value.lastSuccessfulSyncAt !== 'string' ||
          parseStoredTimestamp(value.lastSuccessfulSyncAt) === null))
    ) {
      return null
    }
    return {
      projectId: value.projectId,
      lastSeenAt: value.lastSeenAt as string | null,
      lastSuccessfulSyncAt: value.lastSuccessfulSyncAt as string | null,
    }
  } catch {
    return null
  }
}

function cloudSyncCursorsEqual(left: CloudSyncCursor, right: CloudSyncCursor): boolean {
  return (
    isSameSupabaseProject(left.projectId, right.projectId) &&
    left.lastSeenAt === right.lastSeenAt &&
    left.lastSuccessfulSyncAt === right.lastSuccessfulSyncAt
  )
}

export function resolveSupabaseUrl(projectUrlOrId: string): string {
  const value = projectUrlOrId.trim()

  if (/^https?:\/\//i.test(value)) {
    return new URL(value).origin
  }

  return `https://${value}.supabase.co`
}

export function loadSupabaseConfig(): SupabaseConfig | null {
  try {
    const raw = localStorage.getItem(CONFIG_KEY)
    return raw ? parseSupabaseConfig(raw) : null
  } catch {
    return null
  }
}

export function saveSupabaseConfig(config: SupabaseConfig): void {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config))
}

export function clearSyncConfig(expectedConfig?: SupabaseConfig): boolean {
  if (expectedConfig) {
    const storedConfig = loadSupabaseConfig()
    if (
      storedConfig?.projectId !== expectedConfig.projectId ||
      storedConfig.anonKey !== expectedConfig.anonKey
    ) {
      return false
    }
  }
  removeStorageKey(localStorage, CONFIG_KEY)
  removeStorageKey(localStorage, SYNC_STATE_KEY)
  return true
}

export function loadCloudSyncCursor(config: SupabaseConfig | null): CloudSyncCursor | null {
  try {
    if (!config) return null

    const raw = localStorage.getItem(SYNC_STATE_KEY)
    if (raw !== null) {
      const storedCursor = parseCloudSyncCursor(raw)
      if (storedCursor && isSameSupabaseProject(storedCursor.projectId, config.projectId)) {
        return storedCursor
      }
    }

    const cursor: CloudSyncCursor = {
      projectId: config.projectId,
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    }
    saveCloudSyncCursor(cursor)
    return cursor
  } catch {
    return null
  }
}

export function saveCloudSyncCursor(cursor: CloudSyncCursor): boolean {
  try {
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(cursor))
    const raw = localStorage.getItem(SYNC_STATE_KEY)
    const confirmed = raw === null ? null : parseCloudSyncCursor(raw)
    if (!confirmed || !cloudSyncCursorsEqual(confirmed, cursor)) {
      return false
    }
    return true
  } catch {
    return false
  }
}
