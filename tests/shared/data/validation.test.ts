import { describe, expect, it } from 'vitest'
import type {
  ChecklistContentSnapshot,
  ChecklistData,
} from '../../../src/shared/data/checklistData'
import { isChecklistContentSnapshot, isChecklistData } from '../../../src/shared/data/validation'

function createSnapshot(): ChecklistContentSnapshot {
  return {
    daily: [
      {
        id: 'item-1',
        text: 'Task',
        isCompleted: false,
        isHidden: false,
        order: 1,
        tags: ['Tag'],
      },
    ],
    weekly: [],
    monthly: [],
    lastDailyReset: '2026-07-01T00:00:00.000Z',
    lastWeeklyReset: '2026-07-01T00:00:00.000Z',
    lastMonthlyReset: '2026-07-01T00:00:00.000Z',
  }
}

describe('checklist validation', () => {
  it('accepts complete snapshots and checklist data', () => {
    expect(isChecklistContentSnapshot(createSnapshot())).toBe(true)
    expect(
      isChecklistData({ ...createSnapshot(), settings: settings(), uiPreferences: ui() }),
    ).toBe(true)
  })

  it.each([null, undefined, 'snapshot', 1, [], {}])(
    'rejects a non-snapshot top-level value: %p',
    (value) => {
      expect(isChecklistContentSnapshot(value)).toBe(false)
      expect(isChecklistData(value)).toBe(false)
    },
  )

  it('requires complete settings and UI preferences for ChecklistData', () => {
    const value = { ...createSnapshot(), settings: settings(), uiPreferences: ui() }
    expect(isChecklistData(value)).toBe(true)
    expect(isChecklistData({ ...value, settings: { ...settings(), serverRegion: 'mars' } })).toBe(
      false,
    )
    expect(isChecklistData({ ...value, uiPreferences: { cloudPatchHidden: 'false' } })).toBe(false)
    expect(isChecklistData(createSnapshot())).toBe(false)
  })

  it.each([{ isAutoMoveEnabled: 'false' }, { shouldConfirmDelete: 0 }])(
    'rejects non-boolean settings: %p',
    (changes) => {
      const value = {
        ...createSnapshot(),
        settings: { ...settings(), ...changes },
        uiPreferences: ui(),
      }

      expect(isChecklistData(value)).toBe(false)
    },
  )

  it.each([
    null,
    { id: 1 },
    { id: '' },
    { text: 1 },
    { isCompleted: 'false' },
    { isHidden: 0 },
    { order: '1' },
    { tags: 'Tag' },
    { tags: ['valid', 1] },
  ])('rejects an item with an invalid field: %p', (changes) => {
    const snapshot = createSnapshot()
    snapshot.daily =
      changes === null
        ? [null as unknown as (typeof snapshot.daily)[number]]
        : [{ ...snapshot.daily[0], ...(changes as object) }]

    expect(isChecklistContentSnapshot(snapshot)).toBe(false)
  })

  it.each(['daily', 'weekly', 'monthly'] as const)('requires %s to be an item array', (key) => {
    const snapshot = { ...createSnapshot(), [key]: null }
    expect(isChecklistContentSnapshot(snapshot)).toBe(false)
  })

  it.each(['lastDailyReset', 'lastWeeklyReset', 'lastMonthlyReset'] as const)(
    'requires %s to be a canonical ISO timestamp',
    (key) => {
      const snapshot = { ...createSnapshot(), [key]: 1 }
      expect(isChecklistContentSnapshot(snapshot)).toBe(false)
    },
  )

  it.each([
    'not-a-timestamp',
    '2026-02-30T00:00:00.000Z',
    '2026-07-01T00:00:00Z',
    '2026-07-01T00:00:00.000+00:00',
    '+010000-01-01T00:00:00.000Z',
  ])('rejects %s as a reset timestamp in each cycle', (timestamp) => {
    for (const key of ['lastDailyReset', 'lastWeeklyReset', 'lastMonthlyReset'] as const) {
      expect(isChecklistContentSnapshot({ ...createSnapshot(), [key]: timestamp })).toBe(false)
    }
  })
})

function settings(): ChecklistData['settings'] {
  return { serverRegion: 'asia', isAutoMoveEnabled: true, shouldConfirmDelete: true }
}

function ui(): ChecklistData['uiPreferences'] {
  return { cloudPatchHidden: false }
}
