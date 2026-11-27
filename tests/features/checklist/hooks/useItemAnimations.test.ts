import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useItemAnimations } from '../../../../src/features/checklist/hooks/useItemAnimations'
import type { ChecklistItem } from '../../../../src/shared/data/checklistData'
import { MS } from '../../../../src/shared/platform/timing'

function createItem(id: string): ChecklistItem {
  return { id, text: id, isCompleted: false, isHidden: false, order: 1, tags: [] }
}

describe('useItemAnimations', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('clears all pending insertion animations after later items are added', () => {
    const { result, rerender } = renderHook(
      ({ visibleItems }) =>
        useItemAnimations({
          visibleItems,
          activeTab: 'daily',
          onDelete: vi.fn(),
          onHide: vi.fn(),
        }),
      { initialProps: { visibleItems: [] as ChecklistItem[] } },
    )

    rerender({ visibleItems: [createItem('first')] })
    expect(result.current.getItemAnimation('first').initial).toEqual({ opacity: 0, height: 0 })

    act(() => vi.advanceTimersByTime(MS.ANIMATION_WINDOW / 2))
    rerender({ visibleItems: [createItem('first'), createItem('second')] })
    expect(result.current.getItemAnimation('first').initial).toEqual({ opacity: 0, height: 0 })
    expect(result.current.getItemAnimation('second').initial).toEqual({ opacity: 0, height: 0 })

    act(() => vi.advanceTimersByTime(MS.ANIMATION_WINDOW))
    expect(result.current.getItemAnimation('first').initial).toBe(false)
    expect(result.current.getItemAnimation('second').initial).toBe(false)
  })
})
