import { describe, expect, it, vi } from 'vitest'
import { parseChecklistData } from '../../src/utils/dataMigration'
import { DEFAULT_CHECKLIST_DATA } from '../../src/utils/defaultData'

const timestamps = {
  lastDailyReset: '2026-07-10T12:00:00.000Z',
  lastWeeklyReset: '2026-07-10T12:00:00.000Z',
  lastMonthlyReset: '2026-07-10T12:00:00.000Z',
}

describe('parseChecklistData', () => {
  it.each([null, undefined, 'legacy', 1, []])('rejects non-object input: %p', (value) => {
    expect(parseChecklistData(value)).toBeNull()
  })

  it('preserves canonical item IDs and fills missing checklist settings', () => {
    const input = {
      daily: [
        { id: 'keep-me', text: 'Task', isCompleted: false, isHidden: false, order: 1, tags: [] },
      ],
      weekly: [],
      monthly: [],
      ...timestamps,
    }

    const result = parseChecklistData(input)

    expect(result?.migrated).toBe(false)
    expect(result?.data.daily[0].id).toBe('keep-me')
    expect(result?.data.settings).toEqual(DEFAULT_CHECKLIST_DATA.settings)
    expect(result?.data.uiPreferences).toEqual(DEFAULT_CHECKLIST_DATA.uiPreferences)
  })

  it('fills only missing legacy IDs and preserves existing IDs', () => {
    const result = parseChecklistData({
      daily: [
        { id: 'legacy-stable', text: 'One', completed: true, order: 8 },
        { text: 'Two', completed: false, order: 3 },
      ],
      weekly: [],
      monthly: [],
      ...timestamps,
    })

    expect(result?.migrated).toBe(true)
    expect(result?.data.daily.map(({ id, order }) => ({ id, order }))).toEqual([
      { id: expect.any(String), order: 1 },
      { id: 'legacy-stable', order: 2 },
    ])
    expect(result?.data.daily[1].isCompleted).toBe(true)
  })

  it('migrates legacy fields and prefers modern settings', () => {
    const result = parseChecklistData({
      daily: [],
      weekly: [],
      custom: [{ text: 'Legacy custom', completed: false, order: 1 }],
      resetConfig: { serverRegion: 'europe' },
      settings: {
        serverRegion: 'america',
        isAutoMoveEnabled: true,
        shouldConfirmDelete: true,
        autoMoveCompleted: false,
        confirmDelete: false,
        showCustomTab: true,
      },
      lastDailyReset: timestamps.lastDailyReset,
      lastWeeklyReset: timestamps.lastWeeklyReset,
      lastCustomReset: 'legacy',
    })

    expect(result?.data.monthly[0]).toMatchObject({
      text: 'Legacy custom',
      isCompleted: false,
      order: 1,
    })
    expect(result?.data.settings).toEqual({
      serverRegion: 'america',
      isAutoMoveEnabled: true,
      shouldConfirmDelete: true,
    })
    expect(result?.data.lastMonthlyReset).toBe('legacy')
    expect(result?.data.daily).toEqual([])
  })

  it('rejects invalid settings instead of passing them through', () => {
    const result = parseChecklistData({
      daily: [],
      weekly: [],
      monthly: [],
      ...timestamps,
      settings: { serverRegion: 'mars' },
    })

    expect(result).toBeNull()
  })

  it('requires reset timestamps unless the caller supplies an import fallback', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(timestamps.lastDailyReset))
    const input = { daily: [], weekly: [], monthly: [] }

    expect(parseChecklistData(input)).toBeNull()
    expect(parseChecklistData(input, new Date().toISOString())?.data).toMatchObject(timestamps)
  })

  it('does not mutate untrusted input', () => {
    const input = structuredClone({
      daily: [{ text: 'Legacy', completed: false, order: 1 }],
      weekly: [],
      monthly: [],
      ...timestamps,
    })

    parseChecklistData(input)

    expect(input.daily[0]).toEqual({ text: 'Legacy', completed: false, order: 1 })
  })
})
