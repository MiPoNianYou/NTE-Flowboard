import { describe, expect, it } from 'vitest'
import type { ChecklistData } from '../../../src/shared/data/checklistData'
import { exportData, importData } from '../../../src/shared/data/checklistSerialization'

const exportedFixture: ChecklistData = {
  daily: [],
  weekly: [],
  monthly: [],
  settings: { serverRegion: 'asia', isAutoMoveEnabled: false, shouldConfirmDelete: false },
  uiPreferences: { cloudPatchHidden: true },
  lastDailyReset: '2026-07-01T00:00:00.000Z',
  lastWeeklyReset: '2026-07-01T00:00:00.000Z',
  lastMonthlyReset: '2026-07-01T00:00:00.000Z',
}

describe('exportData', () => {
  it('writes every persisted field in a stable, readable order', () => {
    const exported = exportData(exportedFixture)

    expect(JSON.parse(exported)).toEqual(exportedFixture)
    expect(Object.keys(JSON.parse(exported) as object)).toEqual([
      'daily',
      'weekly',
      'monthly',
      'settings',
      'uiPreferences',
      'lastDailyReset',
      'lastWeeklyReset',
      'lastMonthlyReset',
    ])
    expect(exported).toContain('\n  "daily"')
  })
})

describe('importData', () => {
  it('accepts complete current ChecklistData', () => {
    expect(importData(JSON.stringify(exportedFixture))?.data).toEqual(exportedFixture)
  })

  it.each(['custom', 'resetConfig', 'lastCustomReset', 'customResetMode'])(
    'rejects legacy top-level field %s',
    (key) => {
      expect(importData(JSON.stringify({ ...exportedFixture, [key]: 'legacy' }))).toBeNull()
    },
  )

  it('rejects legacy settings fields', () => {
    const input = {
      ...exportedFixture,
      settings: { ...exportedFixture.settings, autoMoveCompleted: false },
    }

    expect(importData(JSON.stringify(input))).toBeNull()
  })

  it('rejects legacy item fields and old item structure', () => {
    const withLegacyField = {
      ...exportedFixture,
      daily: [
        {
          id: 'legacy-id',
          text: 'Task',
          isCompleted: false,
          isHidden: false,
          order: 1,
          tags: [],
          completed: true,
        },
      ],
    }
    const oldItemStructure = {
      ...exportedFixture,
      daily: [{ text: 'Task', completed: false, hidden: false, order: 1 }],
    }

    expect(importData(JSON.stringify(withLegacyField))).toBeNull()
    expect(importData(JSON.stringify(oldItemStructure))).toBeNull()
  })

  it('rejects missing required fields', () => {
    const missingTimestamp = { ...exportedFixture } as Partial<ChecklistData>
    delete missingTimestamp.lastMonthlyReset
    const missingSettingsField = {
      ...exportedFixture,
      settings: { serverRegion: 'asia', isAutoMoveEnabled: false },
    }
    const missingItemTags = {
      ...exportedFixture,
      daily: [{ id: 'stable-id', text: 'Task', isCompleted: false, isHidden: false, order: 1 }],
    }

    expect(importData(JSON.stringify(missingTimestamp))).toBeNull()
    expect(importData(JSON.stringify(missingSettingsField))).toBeNull()
    expect(importData(JSON.stringify(missingItemTags))).toBeNull()
  })

  it('preserves valid timestamps and explicit false settings', () => {
    const result = importData(JSON.stringify(exportedFixture))

    expect(result?.data).toEqual(exportedFixture)
  })

  it('preserves item IDs when importing canonical checklist data', () => {
    const input: ChecklistData = {
      ...exportedFixture,
      daily: [
        { id: 'stable-id', text: 'Task', isCompleted: false, isHidden: false, order: 1, tags: [] },
      ],
    }

    expect(importData(JSON.stringify(input))?.data).toEqual(input)
  })

  it('rejects malformed JSON and invalid item shapes', () => {
    expect(importData('{')).toBeNull()
    for (const value of [null, 1, 'data', [], {}]) {
      expect(importData(JSON.stringify(value))).toBeNull()
    }
    expect(
      importData(
        JSON.stringify({
          daily: [
            { text: 'Missing state', isCompleted: false, isHidden: false, order: 1, tags: [1] },
          ],
          weekly: [],
          monthly: [],
        }),
      ),
    ).toBeNull()
  })
})
