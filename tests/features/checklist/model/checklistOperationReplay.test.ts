import { describe, expect, it } from 'vitest'
import type { ChecklistData, ChecklistItem } from '../../../../src/shared/data/checklistData'
import type { ChecklistTransition } from '../../../../src/features/checklist/checklistContracts'
import { replayChecklistOperations } from '../../../../src/features/checklist/model/checklistOperationReplay'
import type { ChecklistPendingOperation } from '../../../../src/features/checklist/checklistContracts'

const item = (overrides: Partial<ChecklistItem> = {}): ChecklistItem => ({
  id: 'a',
  text: 'Task A',
  isCompleted: false,
  isHidden: false,
  order: 1,
  tags: [],
  ...overrides,
})

const data = (): ChecklistData => ({
  daily: [item()],
  weekly: [],
  monthly: [],
  lastDailyReset: '2026-01-01T00:00:00.000Z',
  lastWeeklyReset: '2026-01-01T00:00:00.000Z',
  lastMonthlyReset: '2026-01-01T00:00:00.000Z',
  settings: { serverRegion: 'asia', isAutoMoveEnabled: true, shouldConfirmDelete: true },
  uiPreferences: { cloudPatchHidden: false },
})

const operation = (
  version: number,
  transition: ChecklistTransition,
): ChecklistPendingOperation => ({ version, transition })

describe('replayChecklistOperations', () => {
  it('skips operations whose target no longer exists', () => {
    const initialData = data()
    const result = replayChecklistOperations(initialData, [
      operation(1, { kind: 'edit-item', cycle: 'daily', id: 'missing', text: 'Updated', tags: [] }),
    ])

    expect(result).toEqual({
      merged: initialData,
      changed: false,
      retainedOperations: [],
      skippedOperations: 1,
    })
  })

  it('keeps an already-added item in its snapshot position regardless of field order', () => {
    const initialData = data()
    initialData.daily = [item({ order: 3, tags: ['daily', 'priority'] })]
    const addedItem = {
      tags: ['daily', 'priority'],
      id: 'a',
      order: 0,
      text: 'Task A',
      isHidden: false,
      isCompleted: false,
    }
    const result = replayChecklistOperations(initialData, [
      operation(1, { kind: 'add-item', cycle: 'daily', item: addedItem }),
    ])

    expect(result).toEqual({
      merged: initialData,
      changed: false,
      retainedOperations: [],
      skippedOperations: 0,
    })
  })

  it.each([
    { text: 'Different task' },
    { tags: ['priority', 'daily'] },
    { tags: ['daily'] },
    { isCompleted: true },
    { isHidden: true },
  ])('keeps the snapshot item and reports a conflicting add with %o', (changes) => {
    const initialData = data()
    const existing = item({ tags: ['daily', 'priority'] })
    initialData.daily = [existing]
    const result = replayChecklistOperations(initialData, [
      operation(1, { kind: 'add-item', cycle: 'daily', item: { ...existing, ...changes } }),
    ])

    expect(result).toEqual({
      merged: initialData,
      changed: false,
      retainedOperations: [],
      skippedOperations: 1,
    })
  })

  it('replays dependent operations in order and retains applied operations', () => {
    const addedItem = item({ id: 'b', text: 'Task B', order: 2 })
    const operations = [
      operation(1, { kind: 'add-item', cycle: 'daily', item: addedItem }),
      operation(2, { kind: 'set-item-completed', cycle: 'daily', id: 'b', isCompleted: true }),
    ]

    const result = replayChecklistOperations(data(), operations)

    expect(result).toEqual({
      merged: { ...data(), daily: [item(), { ...addedItem, isCompleted: true }] },
      changed: true,
      retainedOperations: operations,
      skippedOperations: 0,
    })
  })
})
