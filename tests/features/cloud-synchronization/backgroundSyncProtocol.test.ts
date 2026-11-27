import { describe, expect, it } from 'vitest'
import {
  acknowledgeBackgroundSync,
  BACKGROUND_SYNC_PROTOCOL_VERSION,
  isValidBackgroundSyncTimestamp,
  mergeBackgroundSyncResult,
  normalizeBackgroundSyncState,
  parseBackgroundSyncResponse,
} from '../../../src/features/cloud-synchronization/backgroundSyncProtocol'
import {
  BACKGROUND_SYNC_RESPONSE_FIXTURES,
  INVALID_BACKGROUND_SYNC_RESPONSES,
} from './backgroundSyncProtocol.fixtures'

describe('background sync protocol', () => {
  it('exposes the current protocol version', () => {
    expect(BACKGROUND_SYNC_PROTOCOL_VERSION).toBe(1)
  })

  it.each(BACKGROUND_SYNC_RESPONSE_FIXTURES)('parses the $name', ({ body, expected }) => {
    expect(parseBackgroundSyncResponse(body)).toEqual(expected)
  })

  it.each(INVALID_BACKGROUND_SYNC_RESPONSES)('rejects invalid response %#', (response) => {
    expect(parseBackgroundSyncResponse(response)).toBeNull()
  })

  it.each(['2026-08-05T02:00:00.000Z', '2026-08-05 02:00:00+08:00', '2026-08-05T02:00:00-0530'])(
    'accepts a valid timestamp %s',
    (value) => {
      expect(isValidBackgroundSyncTimestamp(value)).toBe(true)
    },
  )

  it.each(['2026-02-29T02:00:00.000Z', '2026-08-05', 'not-a-timestamp'])(
    'rejects an invalid timestamp %s',
    (value) => {
      expect(isValidBackgroundSyncTimestamp(value)).toBe(false)
    },
  )

  it.each(['applied', 'conflict', 'error'] as const)(
    'ignores an older %s result even when its target matches the newer pending change',
    (status) => {
      const state = {
        pending: {
          id: 'newer',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          data: { daily: [] },
          expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
          operationVersion: 2,
          operations: [],
          status: 'pending' as const,
          queuedAt: '2026-08-05T01:00:00.000Z',
        },
        lastResult: null,
      }

      expect(
        mergeBackgroundSyncResult(
          state,
          {
            id: 'older',
            supabaseUrl: 'https://project.supabase.co',
            publishableKey: 'key',
            operationVersion: 1,
          },
          {
            status,
            updatedAt: status === 'applied' ? '2026-08-05T02:00:00.000Z' : null,
          },
        ),
      ).toEqual(state)
    },
  )

  it.each([
    { status: 'applied' as const, updatedAt: '2026-08-05T02:00:00.000Z' },
    { status: 'conflict' as const, updatedAt: '2026-08-05T02:00:00.000Z' },
    { status: 'error' as const, updatedAt: null },
  ])('ignores an in-flight result while a snapshot-only conflict is locked', (result) => {
    const state = {
      pending: {
        id: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'key',
        data: { daily: [] },
        expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
        operationVersion: 2,
        operations: [],
        status: 'conflict' as const,
        queuedAt: '2026-08-05T01:00:00.000Z',
      },
      lastResult: {
        status: 'conflict' as const,
        changeId: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'key',
        updatedAt: '2026-08-05T02:00:00.000Z',
        operationVersion: 2,
      },
    }

    expect(
      mergeBackgroundSyncResult(
        state,
        {
          id: 'change-1',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          operationVersion: 2,
        },
        result,
      ),
    ).toEqual(state)
  })

  it('keeps the existing same-change handling when a conflict has operations', () => {
    const state = {
      pending: {
        id: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'key',
        data: { daily: [] },
        expectedUpdatedAt: '2026-08-05T01:00:00.000Z',
        operationVersion: 2,
        operations: [{ version: 1 }],
        status: 'conflict' as const,
        queuedAt: '2026-08-05T01:00:00.000Z',
      },
      lastResult: null,
    }

    expect(
      mergeBackgroundSyncResult(
        state,
        {
          id: 'change-1',
          supabaseUrl: 'https://project.supabase.co',
          publishableKey: 'key',
          operationVersion: 2,
        },
        { status: 'applied', updatedAt: '2026-08-05T02:00:00.000Z' },
      ),
    ).toEqual({
      pending: null,
      lastResult: {
        status: 'applied',
        updatedAt: '2026-08-05T02:00:00.000Z',
        changeId: 'change-1',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'key',
        operationVersion: 2,
      },
    })
  })

  it('acknowledges only the requested change', () => {
    const state = normalizeBackgroundSyncState({
      pending: {
        id: 'pending',
        supabaseUrl: 'https://project.supabase.co',
        publishableKey: 'key',
        data: { daily: [] },
        expectedUpdatedAt: null,
        operationVersion: 1,
        operations: [],
        status: 'pending',
        queuedAt: '2026-08-05T01:00:00.000Z',
      },
      lastResult: null,
    })

    expect(acknowledgeBackgroundSync(state, 'other', '2026-08-05T02:00:00.000Z')).toEqual({
      state,
      hasPendingChange: true,
    })
  })

  it('rejects a non-object stored state without clearing the record', () => {
    expect(() => normalizeBackgroundSyncState('corrupted')).toThrow('BACKGROUND_SYNC_INVALID_STATE')
  })
})
