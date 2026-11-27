import { describe, expect, it } from 'vitest'
import type {
  ChecklistContentSnapshot,
  ChecklistData,
} from '../../../src/shared/data/checklistData'
import {
  parseChecklistContentSnapshot,
  parseChecklistData,
} from '../../../src/shared/data/dataParsing'

const currentData: ChecklistData = {
  daily: [
    { id: 'stable-id', text: 'Task', isCompleted: false, isHidden: false, order: 1, tags: [] },
  ],
  weekly: [],
  monthly: [],
  settings: { serverRegion: 'asia', isAutoMoveEnabled: false, shouldConfirmDelete: false },
  uiPreferences: { cloudPatchHidden: false },
  lastDailyReset: '2026-07-10T12:00:00.000Z',
  lastWeeklyReset: '2026-07-10T12:00:00.000Z',
  lastMonthlyReset: '2026-07-10T12:00:00.000Z',
}

describe('parseChecklistData', () => {
  it.each([null, undefined, 'legacy', 1, []])('rejects non-object input: %p', (value) => {
    expect(parseChecklistData(value)).toBeNull()
  })

  it('returns a deeply isolated copy of valid current ChecklistData', () => {
    const input = structuredClone(currentData)
    const before = structuredClone(input)
    const parsed = parseChecklistData(input)

    expect(parsed).toEqual(currentData)
    expect(parsed).not.toBe(input)
    expect(parsed?.daily[0]).not.toBe(input.daily[0])
    expect(parsed?.daily[0]?.tags).not.toBe(input.daily[0]?.tags)
    parsed!.daily[0].text = 'Changed through parsed data'
    parsed!.daily[0].tags.push('Parsed-only tag')
    parsed!.settings.serverRegion = 'europe'
    expect(input).toEqual(before)
  })

  it.each(['custom', 'resetConfig', 'lastCustomReset', 'customResetMode'])(
    'rejects legacy top-level field %s',
    (key) => {
      expect(parseChecklistData({ ...currentData, [key]: 'legacy' })).toBeNull()
    },
  )

  it.each(['autoMoveCompleted', 'confirmDelete', 'showCustomTab'])(
    'rejects legacy settings field %s',
    (key) => {
      expect(
        parseChecklistData({
          ...currentData,
          settings: { ...currentData.settings, [key]: false },
        }),
      ).toBeNull()
    },
  )

  it('rejects legacy item fields and old item structure', () => {
    const withLegacyField = {
      ...currentData,
      daily: [{ ...currentData.daily[0], completed: true }],
    }
    const oldItemStructure = {
      ...currentData,
      daily: [{ text: 'Task', completed: false, hidden: false, order: 1 }],
    }

    expect(parseChecklistData(withLegacyField)).toBeNull()
    expect(parseChecklistData(oldItemStructure)).toBeNull()
  })

  it('rejects missing required data and item fields', () => {
    const { lastMonthlyReset: _lastMonthlyReset, ...missingTimestamp } = currentData
    const { settings: _settings, ...missingSettings } = currentData
    const missingTags = {
      ...currentData,
      daily: [{ id: 'stable-id', text: 'Task', isCompleted: false, isHidden: false, order: 1 }],
    }

    expect(parseChecklistData(missingTimestamp)).toBeNull()
    expect(parseChecklistData(missingSettings)).toBeNull()
    expect(parseChecklistData(missingTags)).toBeNull()
  })

  it('rejects invalid settings instead of passing them through', () => {
    expect(
      parseChecklistData({
        ...currentData,
        settings: { ...currentData.settings, serverRegion: 'mars' },
      }),
    ).toBeNull()
  })

  it('does not mutate untrusted input', () => {
    const input = structuredClone({ ...currentData, lastCustomReset: 'legacy' })
    const before = structuredClone(input)

    parseChecklistData(input)

    expect(input).toEqual(before)
  })
})

describe('parseChecklistContentSnapshot', () => {
  it('returns a deeply isolated copy of valid current content', () => {
    const input: ChecklistContentSnapshot = {
      daily: structuredClone(currentData.daily),
      weekly: structuredClone(currentData.weekly),
      monthly: structuredClone(currentData.monthly),
      lastDailyReset: currentData.lastDailyReset,
      lastWeeklyReset: currentData.lastWeeklyReset,
      lastMonthlyReset: currentData.lastMonthlyReset,
    }
    const before = structuredClone(input)
    const parsed = parseChecklistContentSnapshot(input)

    expect(parsed).toEqual(input)
    expect(parsed).not.toBe(input)
    expect(parsed?.daily[0]).not.toBe(input.daily[0])
    expect(parsed?.daily[0]?.tags).not.toBe(input.daily[0]?.tags)
    parsed!.daily[0].tags.push('Parsed-only tag')
    parsed!.lastDailyReset = '2026-08-01T12:00:00.000Z'
    expect(input).toEqual(before)
  })
})
