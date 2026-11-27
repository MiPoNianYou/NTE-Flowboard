import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  loadSupabaseConfig,
  saveSupabaseConfig,
  clearSyncConfig,
  loadCloudSyncCursor,
  saveCloudSyncCursor,
  isSameSupabaseProject,
} from '../../../src/features/cloud-synchronization/supabase'
import {
  resetClient,
  SyncError,
  validateConfig,
  detectConditionalWriteCapability,
  pushData,
  pullData,
  subscribeToChanges,
} from '../../../src/features/cloud-synchronization/supabaseRemoteAdapter'
import { createClient } from '@supabase/supabase-js'

const CONFIG_KEY = 'flowboard-cloud-config'
const SYNC_STATE_KEY = 'flowboard-cloud-sync-state'
const LAST_SYNC_KEY = 'flowboard-cloud-last-sync'
const LAST_SEEN_KEY = 'flowboard-cloud-last-seen'

const mockRpc = vi.fn()
const mockMaybeSingle = vi.fn()
const mockSubscribe = vi.fn()
const mockOn = vi.fn().mockReturnThis()
const mockChannel = vi.fn().mockReturnValue({ on: mockOn, subscribe: mockSubscribe })
const mockRemoveChannel = vi.fn()

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(() => ({
    rpc: mockRpc,
    channel: mockChannel,
    removeChannel: mockRemoveChannel,
  })),
}))

beforeEach(() => {
  localStorage.clear()
  resetClient()
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('SyncError', () => {
  it('should be an instance of Error', () => {
    const error = new SyncError('test', 'CODE')
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toBe('test')
    expect(error.code).toBe('CODE')
  })
})

describe('loadSupabaseConfig', () => {
  it('should return null when no config stored', () => {
    expect(loadSupabaseConfig()).toBeNull()
  })

  it.each(['getItem', 'getter'] as const)(
    'should start without cloud config when storage %s throws',
    (failure) => {
      const storageAccess =
        failure === 'getter'
          ? vi.spyOn(globalThis, 'localStorage', 'get')
          : vi.spyOn(Storage.prototype, 'getItem')
      storageAccess.mockImplementation(() => {
        throw new Error('storage blocked')
      })

      try {
        expect(loadSupabaseConfig()).toBeNull()
      } finally {
        storageAccess.mockRestore()
      }
    },
  )

  it('should load new format config', () => {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ projectId: 'p1', anonKey: 'k1' }))
    const config = loadSupabaseConfig()
    expect(config).toEqual({ projectId: 'p1', anonKey: 'k1' })
  })

  it.each([
    ['legacy keys', JSON.stringify({ pid: 'legacy-p', key: 'legacy-k' })],
    ['corrupted JSON', '{invalid'],
    ['a primitive', '"string"'],
    ['an empty object', '{}'],
    ['empty legacy fields', JSON.stringify({ pid: '', key: 'k' })],
  ])('should reject %s', (_caseName, storedValue) => {
    localStorage.setItem(CONFIG_KEY, storedValue)
    expect(loadSupabaseConfig()).toBeNull()
  })

  it('should ignore a legacy config without creating a current config or deleting it', () => {
    const stored = JSON.stringify({ projectId: 'p1', anonKey: 'k1' })
    localStorage.setItem('nte-supabase-config', stored)

    expect(loadSupabaseConfig()).toBeNull()
    expect(localStorage.getItem(CONFIG_KEY)).toBeNull()
    expect(localStorage.getItem('nte-supabase-config')).toBe(stored)
  })

  it('should use the current config without changing a conflicting legacy config', () => {
    localStorage.setItem(CONFIG_KEY, JSON.stringify({ projectId: 'current', anonKey: 'k' }))
    localStorage.setItem(
      'nte-supabase-config',
      JSON.stringify({ projectId: 'legacy', anonKey: 'k' }),
    )
    expect(loadSupabaseConfig()).toEqual({ projectId: 'current', anonKey: 'k' })
    expect(localStorage.getItem('nte-supabase-config')).not.toBeNull()
  })
})

describe('saveSupabaseConfig', () => {
  it('should save and overwrite the active config', () => {
    saveSupabaseConfig({ projectId: 'p1', anonKey: 'k1' })
    expect(loadSupabaseConfig()).toEqual({ projectId: 'p1', anonKey: 'k1' })

    saveSupabaseConfig({ projectId: 'p2', anonKey: 'k2' })
    expect(loadSupabaseConfig()).toEqual({ projectId: 'p2', anonKey: 'k2' })
  })
})

describe('clearSyncConfig', () => {
  it('should remove current sync keys without cleaning retired keys', () => {
    localStorage.setItem(CONFIG_KEY, 'config')
    localStorage.setItem(SYNC_STATE_KEY, 'state')
    localStorage.setItem(LAST_SYNC_KEY, 'sync')
    localStorage.setItem(LAST_SEEN_KEY, 'seen')
    localStorage.setItem('nte-supabase-config', 'legacy-config')
    localStorage.setItem('nte-supabase-last-sync', 'legacy-sync')
    localStorage.setItem('nte-supabase-last-seen', 'legacy-seen')

    expect(clearSyncConfig()).toBe(true)

    expect(localStorage.getItem(CONFIG_KEY)).toBeNull()
    expect(localStorage.getItem(SYNC_STATE_KEY)).toBeNull()
    expect(localStorage.getItem(LAST_SYNC_KEY)).toBe('sync')
    expect(localStorage.getItem(LAST_SEEN_KEY)).toBe('seen')
    expect(localStorage.getItem('nte-supabase-config')).toBe('legacy-config')
    expect(localStorage.getItem('nte-supabase-last-sync')).toBe('legacy-sync')
    expect(localStorage.getItem('nte-supabase-last-seen')).toBe('legacy-seen')
  })

  it('keeps a newer config when clearing an older one', () => {
    const current = { projectId: 'current', anonKey: 'new-key' }
    saveSupabaseConfig(current)
    localStorage.setItem(SYNC_STATE_KEY, 'state')

    expect(clearSyncConfig({ projectId: 'current', anonKey: 'old-key' })).toBe(false)

    expect(loadSupabaseConfig()).toEqual(current)
    expect(localStorage.getItem(SYNC_STATE_KEY)).toBe('state')
  })
})

describe('cloud sync state', () => {
  it('compares project IDs and canonical Supabase URLs as the same project', () => {
    expect(isSameSupabaseProject('project', 'https://project.supabase.co/')).toBe(true)
    expect(isSameSupabaseProject('project', 'other-project')).toBe(false)
  })

  it('should round-trip the combined state', () => {
    const state = {
      projectId: 'p',
      lastSeenAt: '2025-01-15T10:00:00.123456Z',
      lastSuccessfulSyncAt: '2025-01-15T10:01:00Z',
    }

    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
    expect(saveCloudSyncCursor(state)).toBe(true)
    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual(state)
  })

  it.each([
    LAST_SYNC_KEY,
    LAST_SEEN_KEY,
    'flowboard-cloud-last-sync',
    'flowboard-cloud-last-seen',
    'nte-supabase-last-sync',
    'nte-supabase-last-seen',
  ])('should use default sync state without reading or removing retired key %s', (key) => {
    localStorage.setItem(key, '2025-01-15T10:00:00Z')
    const getItem = vi.spyOn(Storage.prototype, 'getItem')

    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
    expect(getItem).not.toHaveBeenCalledWith(key)
    expect(localStorage.getItem(key)).toBe('2025-01-15T10:00:00Z')
  })

  it('should load existing state without deleting conflicting legacy keys', () => {
    localStorage.setItem(
      SYNC_STATE_KEY,
      JSON.stringify({
        projectId: 'p',
        lastSeenAt: '2025-01-15T11:00:00Z',
        lastSuccessfulSyncAt: null,
      }),
    )
    localStorage.setItem('flowboard-cloud-last-seen', '2025-01-15T12:00:00Z')

    expect(loadCloudSyncCursor({ projectId: 'https://p.supabase.co/', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: '2025-01-15T11:00:00Z',
      lastSuccessfulSyncAt: null,
    })
    expect(localStorage.getItem('flowboard-cloud-last-seen')).toBe('2025-01-15T12:00:00Z')
  })

  it('should reset state when it belongs to another project', () => {
    localStorage.setItem(
      SYNC_STATE_KEY,
      JSON.stringify({
        projectId: 'other',
        lastSeenAt: '2025-01-15T11:00:00Z',
        lastSuccessfulSyncAt: '2025-01-15T11:01:00Z',
      }),
    )

    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
  })

  it('should default damaged state without recovering legacy timestamps', () => {
    localStorage.setItem(SYNC_STATE_KEY, '{invalid')
    localStorage.setItem(LAST_SYNC_KEY, '2025-01-15T10:00:00Z')
    localStorage.setItem(LAST_SEEN_KEY, '2025-01-15T11:00:00Z')

    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
    expect(localStorage.getItem(LAST_SYNC_KEY)).toBe('2025-01-15T10:00:00Z')
    expect(localStorage.getItem(LAST_SEEN_KEY)).toBe('2025-01-15T11:00:00Z')
    expect(localStorage.getItem(`${SYNC_STATE_KEY}-corrupted-backup`)).toBeNull()
  })

  it('should return default state when its initial write fails without recovering legacy values', () => {
    localStorage.setItem(LAST_SYNC_KEY, '2025-01-15T10:00:00Z')
    const originalSetItem = Storage.prototype.setItem
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key === SYNC_STATE_KEY) throw new Error('quota exceeded')
      return originalSetItem.call(this, key, value)
    })

    expect(loadCloudSyncCursor({ projectId: 'p', anonKey: 'k' })).toEqual({
      projectId: 'p',
      lastSeenAt: null,
      lastSuccessfulSyncAt: null,
    })
    expect(localStorage.getItem(LAST_SYNC_KEY)).toBe('2025-01-15T10:00:00Z')
    setItem.mockRestore()
  })

  it('should preserve current sync state without config', () => {
    const state = {
      projectId: 'p',
      lastSeenAt: '2025-01-15T11:00:00Z',
      lastSuccessfulSyncAt: '2025-01-15T10:00:00Z',
    }
    localStorage.setItem(SYNC_STATE_KEY, JSON.stringify(state))
    localStorage.setItem(LAST_SYNC_KEY, '2025-01-15T10:00:00Z')
    localStorage.setItem(LAST_SEEN_KEY, '2025-01-15T11:00:00Z')

    expect(loadCloudSyncCursor(null)).toBeNull()
    expect(JSON.parse(localStorage.getItem(SYNC_STATE_KEY)!)).toEqual(state)
    expect(localStorage.getItem(LAST_SYNC_KEY)).toBe('2025-01-15T10:00:00Z')
    expect(localStorage.getItem(LAST_SEEN_KEY)).toBe('2025-01-15T11:00:00Z')
  })
})

describe('resetClient', () => {
  it('recreates a cached client after it is reset', async () => {
    mockRpc.mockReturnValue({ data: [], error: null })
    const config = { projectId: 'proj', anonKey: 'key' }

    await detectConditionalWriteCapability(config)
    const callsBefore = (createClient as ReturnType<typeof vi.fn>).mock.calls.length

    resetClient()

    await detectConditionalWriteCapability(config)
    const callsAfter = (createClient as ReturnType<typeof vi.fn>).mock.calls.length

    expect(callsAfter).toBe(callsBefore + 1)
  })

  it('reuses a client for matching credentials and replaces it when credentials change', async () => {
    mockRpc.mockReturnValue({ data: ['conditional_write_v1'], error: null })
    const config = { projectId: 'project-one', anonKey: 'key-one' }

    await detectConditionalWriteCapability(config)
    await detectConditionalWriteCapability({ ...config })

    expect(createClient).toHaveBeenCalledTimes(1)
    expect(createClient).toHaveBeenNthCalledWith(1, 'https://project-one.supabase.co', 'key-one')

    await detectConditionalWriteCapability({ ...config, anonKey: 'key-two' })
    await detectConditionalWriteCapability({ ...config, projectId: 'project-two' })

    expect(createClient).toHaveBeenCalledTimes(3)
    expect(createClient).toHaveBeenNthCalledWith(2, 'https://project-one.supabase.co', 'key-two')
    expect(createClient).toHaveBeenNthCalledWith(3, 'https://project-two.supabase.co', 'key-one')
  })
})

describe('validateConfig', () => {
  it.each([
    ['https://project-ref.supabase.co/', 'https://project-ref.supabase.co'],
    ['project-ref', 'https://project-ref.supabase.co'],
  ])('should resolve %s to endpoint %s', async (project, endpoint) => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({ data: null, error: null })

    await validateConfig(project, 'test-key')

    expect(createClient).toHaveBeenCalledWith(endpoint, 'test-key', expect.any(Object))
  })

  it('should return true when RPC succeeds', async () => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({ data: null, error: null })
    const result = await validateConfig('test-project', 'test-key')
    expect(result).toEqual({ ok: true })
  })

  it.each(['42883', 'PGRST202'])('should reject a missing pull RPC error %s', async (code) => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({ data: null, error: { code, message: 'not found' } })
    await expect(validateConfig('test-project', 'test-key')).resolves.toEqual({
      ok: false,
      reason: 'table_schema',
      detail: 'not found',
    })
  })

  it('should reject an invalid JWT as an authentication error', async () => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({
      data: null,
      error: { code: 'PGRST301', message: 'invalid JWT' },
    })

    await expect(validateConfig('test-project', 'test-key')).resolves.toEqual({
      ok: false,
      reason: 'auth',
      detail: 'invalid JWT',
    })
  })

  it('should return false when RPC returns other error', async () => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({ data: null, error: { code: '400', message: 'bad request' } })
    const result = await validateConfig('test-project', 'test-key')
    expect(result).toEqual({ ok: false, reason: 'unknown', detail: 'bad request' })
  })

  it('should return false when RPC throws', async () => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockRejectedValue(new Error('network error'))
    const result = await validateConfig('test-project', 'test-key')
    expect(result).toEqual({ ok: false, reason: 'network', detail: 'network error' })
  })
})

describe('pushData', () => {
  it('should return timestamp on success', async () => {
    const timestamp = '2025-01-15T10:00:00Z'
    mockRpc.mockReturnValue({ data: timestamp, error: null })
    const result = await pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] })
    expect(result).toEqual({ outcome: 'applied', updatedAt: timestamp })
  })

  it.each([
    'not-a-timestamp',
    '',
    '2025-99-99T25:61:00Z',
    '2025',
    '2025-02-30T10:00:00Z',
    '2025-01-15T10:00:00+16:00',
  ])('should reject invalid legacy push timestamp %s as INVALID_DATA', async (updatedAt) => {
    mockRpc.mockReturnValue({ data: updatedAt, error: null })
    await expect(pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] })).rejects.toMatchObject({
      code: 'INVALID_DATA',
    })
  })

  it('should perform a conditional write with the last seen timestamp', async () => {
    mockRpc.mockReturnValue({
      data: [{ outcome: 'conflict', updated_at: '2025-01-15T11:00:00Z' }],
      error: null,
    })

    await expect(
      pushData(
        { projectId: 'p', anonKey: 'k' },
        { daily: [] },
        { expectedUpdatedAt: '2025-01-15T10:00:00Z' },
      ),
    ).resolves.toEqual({ outcome: 'conflict', updatedAt: '2025-01-15T11:00:00Z' })
    expect(mockRpc).toHaveBeenCalledWith('upsert_sync_if_unchanged', {
      p_data: JSON.stringify({ daily: [] }, null, 2),
      p_expected_updated_at: '2025-01-15T10:00:00Z',
    })
  })

  it('passes the abort signal to the conditional write request', async () => {
    const { signal } = new AbortController()
    const updatedAt = '2025-01-15T11:00:00Z'
    const abortSignal = vi.fn().mockResolvedValue({
      data: [{ outcome: 'applied', updated_at: updatedAt }],
      error: null,
    })
    mockRpc.mockReturnValueOnce({ abortSignal })

    await expect(
      pushData(
        { projectId: 'p', anonKey: 'k' },
        { daily: [] },
        { expectedUpdatedAt: null, signal },
      ),
    ).resolves.toEqual({ outcome: 'applied', updatedAt })
    expect(abortSignal).toHaveBeenCalledExactlyOnceWith(signal)
  })

  it('should preserve PostgreSQL timestamp output from a conditional write', async () => {
    const updatedAt = '2025-01-15 10:00:00+00'
    mockRpc.mockReturnValue({
      data: [{ outcome: 'applied', updated_at: updatedAt }],
      error: null,
    })

    await expect(
      pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] }, { expectedUpdatedAt: null }),
    ).resolves.toEqual({ outcome: 'applied', updatedAt })
  })

  it('should reject an applied conditional write without updated_at', async () => {
    mockRpc.mockReturnValue({ data: [{ outcome: 'applied', updated_at: null }], error: null })

    await expect(
      pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] }, { expectedUpdatedAt: null }),
    ).rejects.toMatchObject({ code: 'INVALID_DATA' })
  })

  it('should allow a conflict after the remote row was deleted', async () => {
    mockRpc.mockReturnValue({ data: [{ outcome: 'conflict', updated_at: null }], error: null })

    await expect(
      pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] }, { expectedUpdatedAt: null }),
    ).resolves.toEqual({ outcome: 'conflict', updatedAt: null })
  })

  it.each([
    'not-a-timestamp',
    '',
    '2025-99-99T25:61:00Z',
    '2025',
    '2025-02-30T10:00:00Z',
    '2025-01-15T10:00:00+16:00',
    1736935200000,
  ])('should reject invalid conditional push timestamp %s as INVALID_DATA', async (updatedAt) => {
    mockRpc.mockReturnValue({
      data: [{ outcome: 'applied', updated_at: updatedAt }],
      error: null,
    })

    await expect(
      pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] }, { expectedUpdatedAt: null }),
    ).rejects.toMatchObject({ code: 'INVALID_DATA' })
  })

  it('should throw SyncError on RPC error', async () => {
    mockRpc.mockReturnValue({ data: null, error: { message: 'timeout' } })
    await expect(pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] })).rejects.toThrow(
      SyncError,
    )
  })

  it('should throw SyncError when result is not string', async () => {
    mockRpc.mockReturnValue({ data: 123, error: null })
    await expect(pushData({ projectId: 'p', anonKey: 'k' }, { daily: [] })).rejects.toThrow(
      SyncError,
    )
  })
})

describe('detectConditionalWriteCapability', () => {
  it('detects the conditional write capability', async () => {
    mockRpc.mockReturnValue({ data: ['conditional_write_v1'], error: null })

    await expect(detectConditionalWriteCapability({ projectId: 'p', anonKey: 'k' })).resolves.toBe(
      true,
    )
  })

  it('treats a missing capability RPC as unsupported', async () => {
    mockRpc.mockReturnValue({ data: null, error: { code: 'PGRST202' } })

    await expect(detectConditionalWriteCapability({ projectId: 'p', anonKey: 'k' })).resolves.toBe(
      false,
    )
  })
})

describe('pullData', () => {
  const validData = JSON.stringify({
    daily: [],
    weekly: [],
    monthly: [],
    lastDailyReset: '2025-01-15T10:00:00.000Z',
    lastWeeklyReset: '2025-01-15T10:00:00.000Z',
    lastMonthlyReset: '2025-01-15T10:00:00.000Z',
    settings: { serverRegion: 'asia', isAutoMoveEnabled: true, shouldConfirmDelete: true },
    uiPreferences: { cloudPatchHidden: false },
  })

  it('should return parsed data on success', async () => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({
      data: { data: validData, updated_at: '2025-01-15T10:00:00Z' },
      error: null,
    })
    const result = await pullData({ projectId: 'p', anonKey: 'k' })
    expect(result).not.toBeNull()
    expect(result?.data).toBeDefined()
    expect(result?.updatedAt).toBe('2025-01-15T10:00:00Z')
  })

  it('should preserve valid timestamptz strings with a space and offset', async () => {
    const updatedAt = '2025-01-15 10:00:00+00'
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({
      data: { data: validData, updated_at: updatedAt },
      error: null,
    })

    await expect(pullData({ projectId: 'p', anonKey: 'k' })).resolves.toMatchObject({
      updatedAt,
    })
  })

  it.each([
    'not-a-timestamp',
    '',
    '2025-99-99T25:61:00Z',
    '2025',
    '2025-02-30T10:00:00Z',
    '2025-01-15T10:00:00+16:00',
    1736935200000,
  ])('should reject invalid pull timestamp %s as INVALID_DATA', async (updatedAt) => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({
      data: { data: validData, updated_at: updatedAt },
      error: null,
    })

    await expect(pullData({ projectId: 'p', anonKey: 'k' })).rejects.toMatchObject({
      code: 'INVALID_DATA',
    })
  })

  it.each([
    ['missing row', { data: null, error: { code: 'PGRST116' } }],
    ['null row', { data: null, error: null }],
  ])('should return null for %s', async (_caseName, response) => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue(response)
    await expect(pullData({ projectId: 'p', anonKey: 'k' })).resolves.toBeNull()
  })

  it('should reject a legacy cloud snapshot with INVALID_DATA without rewriting it', async () => {
    const row = {
      data: JSON.stringify({
        daily: [{ text: 'Legacy task', completed: true, order: 1 }],
        weekly: [],
        custom: [],
        lastDailyReset: '',
        lastWeeklyReset: '',
        lastCustomReset: '',
      }),
      updated_at: '2025-01-15T10:00:00Z',
    }
    const before = structuredClone(row)
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue({ data: row, error: null })

    await expect(pullData({ projectId: 'p', anonKey: 'k' })).rejects.toMatchObject({
      code: 'INVALID_DATA',
    })
    expect(row).toEqual(before)
    expect(mockRpc).toHaveBeenCalledOnce()
    expect(mockRpc).toHaveBeenCalledWith('pull_sync')
  })

  it.each([
    ['RPC failure', { data: null, error: { code: '500', message: 'server error' } }],
    [
      'invalid JSON',
      { data: { data: 'not-json', updated_at: '2025-01-15T10:00:00Z' }, error: null },
    ],
    [
      'invalid checklist data',
      {
        data: {
          data: JSON.stringify({ invalid: true }),
          updated_at: '2025-01-15T10:00:00Z',
        },
        error: null,
      },
    ],
    [
      'invalid checklist settings',
      {
        data: {
          data: JSON.stringify({
            daily: [],
            weekly: [],
            monthly: [],
            lastDailyReset: '2025-01-15T10:00:00.000Z',
            lastWeeklyReset: '2025-01-15T10:00:00.000Z',
            lastMonthlyReset: '2025-01-15T10:00:00.000Z',
            settings: { serverRegion: 'mars', isAutoMoveEnabled: true, shouldConfirmDelete: true },
            uiPreferences: { cloudPatchHidden: false },
          }),
          updated_at: '2025-01-15T10:00:00Z',
        },
        error: null,
      },
    ],
    ['missing updated_at', { data: { data: validData }, error: null }],
  ])('should throw SyncError for %s', async (_caseName, response) => {
    mockRpc.mockReturnValue({ maybeSingle: mockMaybeSingle })
    mockMaybeSingle.mockReturnValue(response)
    await expect(pullData({ projectId: 'p', anonKey: 'k' })).rejects.toThrow(SyncError)
  })
})

describe('subscribeToChanges', () => {
  it('should register the listener and remove its channel on unsubscribe', () => {
    mockSubscribe.mockReturnValue({})
    const unsubscribe = subscribeToChanges({ projectId: 'p', anonKey: 'k' }, vi.fn())

    expect(mockOn).toHaveBeenCalledWith(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'sync_data' },
      expect.any(Function),
    )
    expect(unsubscribe).toEqual(expect.any(Function))
    unsubscribe!()
    expect(mockRemoveChannel).toHaveBeenCalledOnce()
  })
})
