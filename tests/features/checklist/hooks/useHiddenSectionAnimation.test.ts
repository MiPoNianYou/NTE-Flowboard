import { act, renderHook } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { useHiddenSectionAnimation } from '../../../../src/features/checklist/hooks/useHiddenSectionAnimation'
import type { TabType } from '../../../../src/features/checklist/checklistContracts'

describe('useHiddenSectionAnimation', () => {
  it('ignores an exit completion from a previous checklist after switching back to a visible checklist', () => {
    const { result, rerender } = renderHook(
      ({ isVisible, activeTab }) => useHiddenSectionAnimation(isVisible, activeTab),
      { initialProps: { isVisible: true, activeTab: 'daily' as TabType } },
    )

    rerender({ isVisible: false, activeTab: 'monthly' })
    act(() => result.current.onContentExit())
    const completeMonthlyExit = result.current.onFrameExit

    rerender({ isVisible: true, activeTab: 'weekly' })
    act(() => completeMonthlyExit())

    expect(result.current.state).toBe('visible')
    expect(result.current.shouldHide).toBe(false)
  })
})
