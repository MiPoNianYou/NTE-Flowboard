import { renderHook, act } from '@testing-library/react'
import { beforeEach, describe, it, expect, vi } from 'vitest'
import { useItemHeights } from '../../../../src/features/checklist/hooks/useItemHeights'
import type { TabType } from '../../../../src/features/checklist/checklistContracts'
import { ITEM_HEIGHTS_STORAGE_KEY } from '../../../../src/shared/platform/storage/storageKeys'

describe('useItemHeights', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    localStorage.removeItem(ITEM_HEIGHTS_STORAGE_KEY)
    localStorage.removeItem(`${ITEM_HEIGHTS_STORAGE_KEY}-corrupted-backup`)
    localStorage.removeItem('nte-item-heights')
  })

  it('should round meaningful changes and ignore sub-pixel noise', () => {
    const { result } = renderHook(() => useItemHeights('daily'))
    expect(result.current.getHeight('a')).toBeUndefined()

    act(() => {
      result.current.reportHeight('a', 48.4)
    })
    expect(result.current.getHeight('a')).toBe(48)

    act(() => {
      result.current.reportHeight('a', 48.9)
    })
    expect(result.current.getHeight('a')).toBe(48)

    act(() => {
      result.current.reportHeight('a', 51.6)
    })
    expect(result.current.getHeight('a')).toBe(52)
  })

  it('should isolate tabs and persist the combined cache after the debounce', () => {
    const { result, rerender } = renderHook(({ tab }) => useItemHeights(tab), {
      initialProps: { tab: 'daily' as TabType },
    })

    act(() => {
      result.current.reportHeight('a', 48)
    })

    rerender({ tab: 'weekly' as TabType })

    expect(result.current.getHeight('a')).toBeUndefined()

    act(() => {
      result.current.reportHeight('a', 60)
    })
    expect(result.current.getHeight('a')).toBe(60)

    rerender({ tab: 'daily' })
    expect(result.current.getHeight('a')).toBe(48)

    act(() => {
      vi.advanceTimersByTime(500)
    })
    expect(JSON.parse(localStorage.getItem(ITEM_HEIGHTS_STORAGE_KEY)!)).toEqual({
      daily: { a: 48 },
      weekly: { a: 60 },
    })
  })

  it('should load valid cached heights and ignore malformed entries', () => {
    localStorage.setItem(
      ITEM_HEIGHTS_STORAGE_KEY,
      JSON.stringify({ daily: { valid: 48, invalid: '48' }, weekly: null }),
    )

    const { result } = renderHook(() => useItemHeights('daily'))

    expect(result.current.getHeight('valid')).toBe(48)
    expect(result.current.getHeight('invalid')).toBeUndefined()
  })

  it('should recover from a corrupted cache', () => {
    localStorage.setItem(ITEM_HEIGHTS_STORAGE_KEY, '{broken')

    const { result } = renderHook(() => useItemHeights('daily'))

    expect(result.current.getHeight('a')).toBeUndefined()
    expect(localStorage.getItem(`${ITEM_HEIGHTS_STORAGE_KEY}-corrupted-backup`)).toBe('{broken')
  })

  it('should ignore a legacy cache without removing it', () => {
    const stored = JSON.stringify({ daily: { legacy: 41.4 } })
    localStorage.setItem('nte-item-heights', stored)
    const { result } = renderHook(() => useItemHeights('daily'))
    expect(result.current.getHeight('legacy')).toBeUndefined()
    expect(localStorage.getItem('nte-item-heights')).toBe(stored)
    expect(localStorage.getItem(ITEM_HEIGHTS_STORAGE_KEY)).toBeNull()
  })

  it('should keep a conflicting legacy cache while using the current cache', () => {
    localStorage.setItem(ITEM_HEIGHTS_STORAGE_KEY, JSON.stringify({ daily: { current: 50 } }))
    localStorage.setItem('nte-item-heights', JSON.stringify({ daily: { legacy: 41 } }))
    const { result } = renderHook(() => useItemHeights('daily'))
    expect(result.current.getHeight('current')).toBe(50)
    expect(result.current.getHeight('legacy')).toBeUndefined()
    expect(localStorage.getItem('nte-item-heights')).not.toBeNull()
  })

  it('loads the cache once per hook instance', () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem')
    const { result } = renderHook(() => useItemHeights('daily'))
    const readsAfterMount = getItemSpy.mock.calls.filter(
      ([key]) => key === ITEM_HEIGHTS_STORAGE_KEY,
    ).length

    act(() => result.current.reportHeight('a', 48))

    expect(getItemSpy.mock.calls.filter(([key]) => key === ITEM_HEIGHTS_STORAGE_KEY)).toHaveLength(
      readsAfterMount,
    )
  })

  it('persists changes from separate instances without canceling or overwriting each other', () => {
    const daily = renderHook(() => useItemHeights('daily'))
    const weekly = renderHook(() => useItemHeights('weekly'))

    act(() => {
      daily.result.current.reportHeight('daily-item', 48)
      weekly.result.current.reportHeight('weekly-item', 60)
      vi.advanceTimersByTime(500)
    })

    expect(JSON.parse(localStorage.getItem(ITEM_HEIGHTS_STORAGE_KEY)!)).toEqual({
      daily: { 'daily-item': 48 },
      weekly: { 'weekly-item': 60 },
    })
  })

  it('flushes pending measurements when its owner unmounts', () => {
    const { result, unmount } = renderHook(() => useItemHeights('daily'))

    act(() => result.current.reportHeight('a', 48))
    unmount()

    expect(JSON.parse(localStorage.getItem(ITEM_HEIGHTS_STORAGE_KEY)!)).toEqual({
      daily: { a: 48 },
    })
  })
})
