import type { TabType } from '../checklistContracts'

export const UI = {
  DRAG_DISTANCE: 8,
} as const

export const TAB_ORDER: Record<TabType, number> = { daily: 0, weekly: 1, monthly: 2 }
