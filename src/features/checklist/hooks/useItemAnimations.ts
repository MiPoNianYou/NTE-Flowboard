import { useRef, useEffect, useCallback } from 'react'
import type { ChecklistItem } from '../../../shared/data/checklistData'
import type { TabType } from '../checklistContracts'
import { MS } from '../../../shared/platform/timing'
import { ITEM_ENTRY } from '../../../shared/ui/motion'

interface UseItemAnimationsOptions {
  visibleItems: ChecklistItem[]
  activeTab: TabType
  onDelete: (tab: TabType, id: string) => void
  onHide: (tab: TabType, id: string) => void
}

interface ItemAnimationValues {
  initial: { opacity: number; height?: number } | false
  animate: { opacity: number; height?: number | string }
  transition: Record<string, unknown>
}

interface UseItemAnimationsResult {
  handleDeleteStart: (tab: TabType, id: string) => void
  handleHideStart: (tab: TabType, id: string) => void
  getItemAnimation: (id: string) => ItemAnimationValues
}

export function useItemAnimations({
  visibleItems,
  activeTab,
  onDelete,
  onHide,
}: UseItemAnimationsOptions): UseItemAnimationsResult {
  const prevItemsRef = useRef<ChecklistItem[]>(visibleItems)
  const newOrdersRef = useRef<Set<string>>(new Set())
  const newIdsRef = useRef<string[]>([])
  const animationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const prevTabRef = useRef<TabType>(activeTab)
  if (prevTabRef.current !== activeTab) {
    newOrdersRef.current.clear()
    newIdsRef.current = []
    prevItemsRef.current = visibleItems
    prevTabRef.current = activeTab
  }

  const prevIds = new Set(prevItemsRef.current.map((item) => item.id))
  const currentIds = new Set(visibleItems.map((item) => item.id))
  const newlyAddedIds = [...currentIds].filter((id) => !prevIds.has(id))

  if (newlyAddedIds.length > 0) {
    newlyAddedIds.forEach((id) => newOrdersRef.current.add(id))
    newIdsRef.current = [...new Set([...newIdsRef.current, ...newlyAddedIds])]
  }

  useEffect(() => {
    const ids = newIdsRef.current
    if (ids.length === 0) return
    if (animationTimerRef.current) clearTimeout(animationTimerRef.current)
    animationTimerRef.current = setTimeout(() => {
      ids.forEach((id) => newOrdersRef.current.delete(id))
      newIdsRef.current = newIdsRef.current.filter((id) => !ids.includes(id))
      animationTimerRef.current = null
    }, MS.ANIMATION_WINDOW)
    return () => {
      if (animationTimerRef.current) clearTimeout(animationTimerRef.current)
    }
  }, [visibleItems])

  useEffect(() => {
    prevItemsRef.current = visibleItems
  })

  const handleDeleteStart = useCallback(
    (tab: TabType, id: string) => {
      onDelete(tab, id)
    },
    [onDelete],
  )

  const handleHideStart = useCallback(
    (tab: TabType, id: string) => {
      onHide(tab, id)
    },
    [onHide],
  )

  const getItemAnimation = useCallback((id: string): ItemAnimationValues => {
    const isNew = newOrdersRef.current.has(id)

    const initial = isNew ? { opacity: 0, height: 0 } : false
    const animate = { opacity: 1, height: 'auto' }
    const transition = { ...ITEM_ENTRY }

    return { initial, animate, transition }
  }, [])

  return {
    handleDeleteStart,
    handleHideStart,
    getItemAnimation,
  }
}
