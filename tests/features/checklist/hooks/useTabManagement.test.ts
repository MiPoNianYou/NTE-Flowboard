import { renderHook, act } from '@testing-library/react'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { useTabManagement } from '../../../../src/features/checklist/hooks/useTabManagement'

describe('useTabManagement', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  it.each([
    [null, 'daily'],
    ['invalid', 'daily'],
    ['weekly', 'weekly'],
  ])('should resolve stored tab %s to %s', (stored, expected) => {
    if (stored) localStorage.setItem('flowboard-active-tab', stored)
    const { result } = renderHook(() => useTabManagement())
    expect(result.current.activeTab).toBe(expected)
  })

  it('should update the tab, persistence, and navigation direction together', () => {
    const { result } = renderHook(() => useTabManagement())

    act(() => {
      result.current.setActiveTab('monthly')
    })
    expect(result.current.activeTab).toBe('monthly')
    expect(result.current.direction).toBe('down')
    expect(localStorage.getItem('flowboard-active-tab')).toBe('monthly')

    act(() => {
      result.current.setActiveTab('weekly')
    })
    expect(result.current.activeTab).toBe('weekly')
    expect(result.current.direction).toBe('up')
    expect(localStorage.getItem('flowboard-active-tab')).toBe('weekly')
  })

  it('should use the default tab without reading or removing a legacy tab', () => {
    localStorage.setItem('nte-tab', 'monthly')
    const { result } = renderHook(() => useTabManagement())
    expect(result.current.activeTab).toBe('daily')
    expect(localStorage.getItem('nte-tab')).toBe('monthly')
    expect(localStorage.getItem('flowboard-active-tab')).toBe('daily')
  })

  it('should use the current tab without changing a conflicting legacy tab', () => {
    localStorage.setItem('flowboard-active-tab', 'daily')
    localStorage.setItem('nte-tab', 'monthly')
    const { result } = renderHook(() => useTabManagement())
    expect(result.current.activeTab).toBe('daily')
    expect(localStorage.getItem('nte-tab')).toBe('monthly')
  })

  it.each(['getItem', 'setItem', 'getter'] as const)(
    'should mount the tab controls when storage %s throws',
    (failure) => {
      localStorage.setItem('flowboard-active-tab', 'weekly')
      const storageAccess =
        failure === 'getter'
          ? vi.spyOn(globalThis, 'localStorage', 'get')
          : vi.spyOn(Storage.prototype, failure)
      storageAccess.mockImplementation(() => {
        throw new Error('storage blocked')
      })

      try {
        const { result, unmount } = renderHook(() => useTabManagement())

        expect(result.current.activeTab).toBe(failure === 'setItem' ? 'weekly' : 'daily')
        unmount()
      } finally {
        storageAccess.mockRestore()
      }
    },
  )
})
