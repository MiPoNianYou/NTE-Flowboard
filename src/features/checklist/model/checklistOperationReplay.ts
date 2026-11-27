import type {
  ChecklistCycle,
  ChecklistData,
  ChecklistItem,
} from '../../../shared/data/checklistData'
import type { ChecklistPendingOperation, ChecklistTransition } from '../checklistContracts'
import { applyChecklistTransition, sameTags } from './checklistTransitions'

function matchesAddedItem(existing: ChecklistItem, added: ChecklistItem): boolean {
  return (
    existing.text === added.text &&
    existing.isCompleted === added.isCompleted &&
    existing.isHidden === added.isHidden &&
    sameTags(existing.tags, added.tags)
  )
}

function operationTargetsMissing(
  data: ChecklistData,
  transition: Exclude<ChecklistTransition, { kind: 'add-item' }>,
): boolean {
  if (
    transition.kind === 'update-settings' ||
    transition.kind === 'update-ui-preferences' ||
    transition.kind === 'apply-due-resets' ||
    transition.kind === 'manual-reset' ||
    transition.kind === 'restore-checklist-content' ||
    transition.kind === 'replace-data'
  ) {
    return false
  }
  const items = data[transition.cycle]
  if (transition.kind === 'reorder-item') {
    return (
      !items.some((item) => item.id === transition.activeId) ||
      !items.some((item) => item.id === transition.overId)
    )
  }
  return !items.some((item) => item.id === transition.id)
}

export function replayChecklistOperations(
  data: ChecklistData,
  operations: ChecklistPendingOperation[],
) {
  let merged = data
  let changed = false
  let skippedOperations = 0
  const retainedOperations: ChecklistPendingOperation[] = []

  for (const operation of operations) {
    const transition = operation.transition
    if (transition.kind === 'add-item') {
      const existing = merged[transition.cycle].find((item) => item.id === transition.item.id)
      if (existing) {
        if (!matchesAddedItem(existing, transition.item)) skippedOperations += 1
        continue
      }
    } else if (operationTargetsMissing(merged, transition)) {
      skippedOperations += 1
      continue
    }
    const next = applyChecklistTransition(merged, transition)
    if (next === merged) continue
    merged = next
    changed = true
    retainedOperations.push(operation)
  }

  return { merged, changed, retainedOperations, skippedOperations }
}

export function matchesReplayedOrder(
  replayed: ChecklistData,
  captured: ChecklistData,
  operations: ChecklistPendingOperation[],
): boolean {
  const cycles = new Set(
    operations.flatMap(({ transition }) =>
      transition.kind === 'reorder-item' ? [transition.cycle] : [],
    ),
  )
  const order = (data: ChecklistData, cycle: ChecklistCycle) =>
    [...data[cycle]].sort((left, right) => left.order - right.order).map(({ id }) => id)
  for (const cycle of cycles) {
    const actual = order(replayed, cycle)
    const expected = order(captured, cycle)
    const actualIds = new Set(actual)
    const expectedIds = new Set(expected)
    const shared = expected.filter((id) => actualIds.has(id))
    if (actual.filter((id) => expectedIds.has(id)).some((id, index) => id !== shared[index])) {
      return false
    }
  }
  return true
}
