import { screen } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { DndContext, useSensor, type Announcements } from '@dnd-kit/core'
import { EscapeGuardKeyboardSensor } from '../../../../src/features/checklist/ui/EscapeGuardKeyboardSensor'
import { ChecklistPanel } from '../../../../src/features/checklist/ui/ChecklistPanel'
import type { ChecklistItem } from '../../../../src/shared/data/checklistData'
import { renderWithTheme } from '../../../shared/renderWithTheme'

vi.mock('@dnd-kit/core', () => ({
  DndContext: vi.fn(({ children }: { children: React.ReactNode }) => <div>{children}</div>),
  DragOverlay: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  KeyboardSensor: class KeyboardSensor {},
  PointerSensor: class {},
  useSensor: vi.fn(),
  useSensors: vi.fn(() => []),
  closestCenter: vi.fn(),
}))

vi.mock('@dnd-kit/sortable', () => ({
  SortableContext: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  sortableKeyboardCoordinates: vi.fn(),
  verticalListSortingStrategy: vi.fn(),
  useSortable: vi.fn(() => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    isDragging: false,
  })),
}))

vi.mock('../../../../src/features/checklist/model/tagColors', () => ({
  getTagColors: vi.fn(() => ({ text: '#EF4444', backgroundColor: '#ef444424' })),
}))

vi.mock('../../../../src/features/checklist/hooks/usePendingDelete', () => ({
  usePendingDelete: vi.fn(() => ({
    handleDelete: vi.fn(),
    isPending: vi.fn(() => false),
  })),
}))

vi.mock('../../../../src/features/checklist/ui/EmptyState', () => ({
  EmptyState: ({ title, subtitle }: { title: string; subtitle?: string }) => (
    <div>
      <div>{title}</div>
      {subtitle && <div>{subtitle}</div>}
    </div>
  ),
}))

vi.mock('../../../../src/features/checklist/ui/ChecklistItemRow/index', () => ({
  ChecklistItemRow: ({ item }: { item: ChecklistItem }) => (
    <div data-testid="item">{item.text}</div>
  ),
}))

const mockItems: ChecklistItem[] = [
  { id: 'cp1', text: '任务1', isCompleted: false, isHidden: false, order: 1, tags: [] },
  { id: 'cp2', text: '任务2', isCompleted: true, isHidden: false, order: 2, tags: ['地图'] },
]

describe('ChecklistPanel', () => {
  it('configures keyboard sorting and localized position announcements', () => {
    renderWithTheme(
      <ChecklistPanel
        visibleItems={mockItems}
        activeTab="daily"
        direction="down"
        isAutoMoveEnabled={false}
        onToggle={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onHide={vi.fn()}
        onReorder={vi.fn()}
        shouldConfirmDelete={false}
      />,
    )

    const keyboardSensorOptions = vi
      .mocked(useSensor)
      .mock.calls.find(([sensor]) => sensor === EscapeGuardKeyboardSensor)?.[1]
    expect(keyboardSensorOptions).toEqual({ coordinateGetter: expect.any(Function) })

    const dndCalls = vi.mocked(DndContext).mock.calls
    const accessibility = dndCalls[dndCalls.length - 1]?.[0].accessibility
    expect(accessibility?.screenReaderInstructions?.draggable).toContain('按 Enter 或空格键')
    const active = {
      id: 'cp1',
      data: { current: { text: '任务1' } },
    } as unknown as Parameters<Announcements['onDragStart']>[0]['active']

    expect(accessibility?.announcements?.onDragStart?.({ active })).toContain(
      '已抓取任务「任务1」，当前位置第 1 项，共 2 项。',
    )
    expect(
      accessibility?.announcements?.onDragOver?.({
        active,
        over: { id: 'cp1', data: { current: {} } } as Parameters<
          Announcements['onDragOver']
        >[0]['over'],
      }),
    ).toBeUndefined()
    expect(
      accessibility?.announcements?.onDragOver?.({
        active,
        over: { id: 'cp2', data: { current: {} } } as Parameters<
          Announcements['onDragOver']
        >[0]['over'],
      }),
    ).toContain('任务「任务1」已移动到第 2 项，共 2 项。')
  })

  it('should render visible items', () => {
    renderWithTheme(
      <ChecklistPanel
        visibleItems={mockItems}
        activeTab="daily"
        direction="down"
        isAutoMoveEnabled={false}
        onToggle={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onHide={vi.fn()}
        onReorder={vi.fn()}
        shouldConfirmDelete={false}
      />,
    )
    expect(screen.getByText('任务1')).toBeInTheDocument()
    expect(screen.getByText('任务2')).toBeInTheDocument()
  })

  it('should render empty state when no items', () => {
    renderWithTheme(
      <ChecklistPanel
        visibleItems={[]}
        activeTab="daily"
        direction="down"
        isAutoMoveEnabled={false}
        onToggle={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onHide={vi.fn()}
        onReorder={vi.fn()}
        shouldConfirmDelete={false}
      />,
    )
    expect(screen.getByText('暂无任务')).toBeInTheDocument()
  })

  it('should move completed items to bottom when isAutoMoveEnabled is true', () => {
    const items: ChecklistItem[] = [
      { id: 'cm1', text: '已完成', isCompleted: true, isHidden: false, order: 1, tags: [] },
      { id: 'cm2', text: '未完成', isCompleted: false, isHidden: false, order: 2, tags: [] },
    ]
    renderWithTheme(
      <ChecklistPanel
        visibleItems={items}
        activeTab="daily"
        direction="down"
        isAutoMoveEnabled={true}
        onToggle={vi.fn()}
        onEdit={vi.fn()}
        onDelete={vi.fn()}
        onHide={vi.fn()}
        onReorder={vi.fn()}
        shouldConfirmDelete={false}
      />,
    )
    const renderedItems = screen.getAllByTestId('item')
    expect(renderedItems[0].textContent).toBe('未完成')
    expect(renderedItems[1].textContent).toBe('已完成')
  })
})
