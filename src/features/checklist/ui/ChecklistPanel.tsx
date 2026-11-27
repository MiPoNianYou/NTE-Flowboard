import { useRef, useCallback, useMemo, useState, useLayoutEffect, useEffect } from 'react'
import { motion, AnimatePresence } from 'motion/react'
import {
  type CollisionDetection,
  type DragEndEvent,
  type DragStartEvent,
  type DragCancelEvent,
  type KeyboardCoordinateGetter,
  type Announcements,
  type ScreenReaderInstructions,
  PointerSensor,
  rectIntersection,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import type { ChecklistItem } from '../../../shared/data/checklistData'
import type { TabType } from '../checklistContracts'
import type { TabDirection } from '../hooks/useTabManagement'
import { EscapeGuardKeyboardSensor } from './EscapeGuardKeyboardSensor'
import { ChecklistItemRow } from './ChecklistItemRow/index'
import { EmptyState } from './EmptyState'
import { SortList } from './SortList'
import { sortableKeyboardCoordinates } from '@dnd-kit/sortable'
import { useSortedItems } from '../hooks/useSortedItems'
import { useItemAnimations } from '../hooks/useItemAnimations'
import { useItemHeights } from '../hooks/useItemHeights'
import { useMeasuredHeight } from '../../../shared/hooks/useMeasuredHeight'
import { CARD_STYLES } from '../../../shared/ui/stylePresets'
import { cn } from '../../../shared/ui/cn'
import { UI } from '../model/constants'
import { SPRING, ENTRY, PAGE, DRAG_LAYOUT, DROP_ANIMATION_MS } from '../../../shared/ui/motion'
import { useTranslation } from 'react-i18next'

interface ChecklistPanelProps {
  visibleItems: ChecklistItem[]
  activeTab: TabType
  direction: TabDirection
  isAutoMoveEnabled: boolean
  onToggle: (tab: TabType, id: string) => void
  onEdit: (tab: TabType, id: string, text: string, tags: string[]) => void
  onDelete: (tab: TabType, id: string) => void
  onHide: (tab: TabType, id: string) => void
  onReorder: (tab: TabType, activeId: string, overId: string) => void
  shouldConfirmDelete: boolean
  emptyAction?: React.ReactNode
}

export function ChecklistPanel({
  visibleItems,
  activeTab,
  direction,
  isAutoMoveEnabled,
  onToggle,
  onEdit,
  onDelete,
  onHide,
  onReorder,
  shouldConfirmDelete,
  emptyAction,
}: ChecklistPanelProps) {
  const { t } = useTranslation()
  const { sortedItems, sortedItemIds } = useSortedItems(visibleItems, isAutoMoveEnabled)
  const outerRef = useRef<HTMLDivElement>(null)
  const [verticalPadding, setVerticalPadding] = useState(0)
  const { handleDeleteStart, handleHideStart, getItemAnimation } = useItemAnimations({
    visibleItems,
    activeTab,
    onDelete,
    onHide,
  })
  const { reportHeight, getHeight } = useItemHeights(activeTab)
  const [emptyContentRef, emptyContentHeight] = useMeasuredHeight<HTMLDivElement>()
  const [totalHeight, setTotalHeight] = useState<number | null>(null)
  const lastSetHeightRef = useRef<number | null>(null)
  const isFirstSetRef = useRef(true)

  const enterInitial = useMemo(
    () => ({ opacity: 0, y: direction === 'down' ? -16 : 16 }),
    [direction],
  )
  const exitAnimate = useMemo(
    () => ({ opacity: 0, y: direction === 'down' ? 16 : -16, transition: PAGE }),
    [direction],
  )

  useLayoutEffect(() => {
    if (!outerRef.current) return
    const style = window.getComputedStyle(outerRef.current)
    const paddingTop = parseFloat(style.paddingTop)
    const paddingBottom = parseFloat(style.paddingBottom)
    const borderTop = parseFloat(style.borderTopWidth)
    const borderBottom = parseFloat(style.borderBottomWidth)
    setVerticalPadding(paddingTop + paddingBottom + borderTop + borderBottom)
  }, [])

  const itemIds = useMemo(() => sortedItems.map((i) => i.id), [sortedItems])
  const itemSpacing = sortedItems.length > 1 ? (sortedItems.length - 1) * 6 : 0

  let measuredHeight: number | null = null
  if (sortedItems.length > 0) {
    const measuredTotal = itemIds.reduce((sum, id) => {
      const h = getHeight(id)
      return sum + (h !== undefined ? h : 0)
    }, 0)
    const measuredCount = itemIds.filter((id) => getHeight(id) !== undefined).length
    if (measuredCount > 0) {
      measuredHeight = measuredTotal + itemSpacing + verticalPadding
    }
  } else if (sortedItems.length === 0 && emptyContentHeight !== null) {
    measuredHeight = emptyContentHeight + verticalPadding
  }

  useLayoutEffect(() => {
    if (
      measuredHeight !== null &&
      verticalPadding > 0 &&
      measuredHeight !== lastSetHeightRef.current
    ) {
      lastSetHeightRef.current = measuredHeight
      setTotalHeight(measuredHeight)
    }
  }, [measuredHeight, verticalPadding])

  useEffect(() => {
    if (totalHeight !== null && isFirstSetRef.current) {
      isFirstSetRef.current = false
    }
  }, [totalHeight])

  const isKeyboardDragRef = useRef(false)
  const hasKeyboardMovedRef = useRef(false)
  const dropTargetIdRef = useRef<string | number | null>(null)

  const keyboardCoordinateGetter = useCallback<KeyboardCoordinateGetter>((event, args) => {
    const coordinates = sortableKeyboardCoordinates(event, args)
    if (
      coordinates &&
      (coordinates.x !== args.currentCoordinates.x || coordinates.y !== args.currentCoordinates.y)
    ) {
      hasKeyboardMovedRef.current = true
    }
    return coordinates
  }, [])

  const collisionDetection = useCallback<CollisionDetection>(
    (args) =>
      isKeyboardDragRef.current && !hasKeyboardMovedRef.current
        ? [{ id: args.active.id }]
        : rectIntersection(args),
    [],
  )

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: UI.DRAG_DISTANCE } }),
    useSensor(EscapeGuardKeyboardSensor, { coordinateGetter: keyboardCoordinateGetter }),
  )

  const accessibility = useMemo(() => {
    const getItemName = (id: string | number, text?: unknown) =>
      typeof text === 'string' ? text : String(id)
    const getPosition = (id: string | number) =>
      Math.max(sortedItems.findIndex((item) => item.id === String(id)) + 1, 1)

    const announcements: Announcements = {
      onDragStart: ({ active }) =>
        t('item.dragStarted', {
          name: getItemName(active.id, active.data.current?.text),
          position: getPosition(active.id),
          count: sortedItems.length,
        }),
      onDragOver: ({ active, over }) =>
        over && over.id !== active.id
          ? t('item.dragMoved', {
              name: getItemName(active.id, active.data.current?.text),
              position: getPosition(over.id),
              count: sortedItems.length,
            })
          : undefined,
      onDragEnd: ({ active, over }) =>
        t('item.dragDropped', {
          name: getItemName(active.id, active.data.current?.text),
          position: getPosition(dropTargetIdRef.current ?? over?.id ?? active.id),
          count: sortedItems.length,
        }),
      onDragCancel: ({ active }) =>
        t('item.dragCanceled', {
          name: getItemName(active.id, active.data.current?.text),
          position: getPosition(active.id),
          count: sortedItems.length,
        }),
    }

    const screenReaderInstructions: ScreenReaderInstructions = {
      draggable: t('item.dragInstructions'),
    }

    return { announcements, screenReaderInstructions }
  }, [sortedItems, t])

  const [activeId, setActiveId] = useState<string | null>(null)
  const [lastDroppedId, setLastDroppedId] = useState<string | null>(null)

  const handleDragStart = useCallback((event: DragStartEvent) => {
    isKeyboardDragRef.current = event.activatorEvent.type === 'keydown'
    hasKeyboardMovedRef.current = false
    dropTargetIdRef.current = null
    setActiveId(String(event.active.id))
  }, [])

  const handleDragEnd = useCallback(
    (event: DragEndEvent) => {
      const { active, over, collisions } = event
      const targetId = isKeyboardDragRef.current ? (collisions?.[0]?.id ?? active.id) : over?.id
      const droppedId = String(active.id)
      isKeyboardDragRef.current = false
      hasKeyboardMovedRef.current = false
      dropTargetIdRef.current = targetId ?? null
      setActiveId(null)
      setLastDroppedId(droppedId)
      setTimeout(() => setLastDroppedId(null), DROP_ANIMATION_MS)
      if (targetId !== undefined && active.id !== targetId) {
        onReorder(activeTab, droppedId, String(targetId))
      }
    },
    [onReorder, activeTab],
  )

  const handleDragCancel = useCallback((_event: DragCancelEvent) => {
    isKeyboardDragRef.current = false
    hasKeyboardMovedRef.current = false
    setActiveId(null)
  }, [])

  const activeItem = activeId ? sortedItems.find((i) => i.id === activeId) : null

  const isEmpty = visibleItems.length === 0

  return (
    <motion.div
      ref={outerRef}
      animate={totalHeight !== null ? { height: totalHeight } : undefined}
      transition={!isFirstSetRef.current ? SPRING : { duration: 0 }}
      className={cn(CARD_STYLES.panel, 'overflow-hidden')}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={activeTab}
          initial={enterInitial}
          animate={{ opacity: 1, y: 0, transition: ENTRY }}
          exit={exitAnimate}
        >
          <div className="relative">
            <div ref={sortedItems.length === 0 ? emptyContentRef : undefined}>
              {isEmpty ? (
                <EmptyState title={t('checklist.emptyTitle')} action={emptyAction} />
              ) : (
                <div className="space-y-1.5">
                  <SortList
                    sortedItemIds={sortedItemIds}
                    sensors={sensors}
                    accessibility={accessibility}
                    collisionDetection={collisionDetection}
                    onDragStart={handleDragStart}
                    onDragEnd={handleDragEnd}
                    onDragCancel={handleDragCancel}
                    overlay={
                      activeItem ? (
                        <ChecklistItemRow
                          item={activeItem}
                          tab={activeTab}
                          onToggle={onToggle}
                          onEdit={onEdit}
                          onDelete={handleDeleteStart}
                          onHide={handleHideStart}
                          shouldConfirmDelete={shouldConfirmDelete}
                          onHeightChange={reportHeight}
                          suppressMountAnimation
                          isDragOverlay
                        />
                      ) : undefined
                    }
                  >
                    <AnimatePresence mode="popLayout">
                      {sortedItems.map((item) => {
                        const animation = getItemAnimation(item.id)
                        return (
                          <motion.div
                            key={item.id}
                            layout="position"
                            initial={animation.initial}
                            animate={item.id === lastDroppedId ? { opacity: 0 } : animation.animate}
                            transition={
                              item.id === lastDroppedId
                                ? { duration: 0 }
                                : activeId
                                  ? DRAG_LAYOUT
                                  : animation.transition
                            }
                          >
                            <ChecklistItemRow
                              item={item}
                              tab={activeTab}
                              onToggle={onToggle}
                              onEdit={onEdit}
                              onDelete={handleDeleteStart}
                              onHide={handleHideStart}
                              shouldConfirmDelete={shouldConfirmDelete}
                              onHeightChange={reportHeight}
                              suppressMountAnimation={isFirstSetRef.current}
                            />
                          </motion.div>
                        )
                      })}
                    </AnimatePresence>
                  </SortList>
                </div>
              )}
            </div>
          </div>
        </motion.div>
      </AnimatePresence>
    </motion.div>
  )
}
