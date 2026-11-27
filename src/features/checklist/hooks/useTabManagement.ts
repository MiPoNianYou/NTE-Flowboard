import { useState, useEffect, useCallback, useRef } from 'react'
import type { TabType } from '../checklistContracts'
import { TAB_ORDER } from '../model/constants'

const parseTab = (raw: string): TabType | null =>
  raw === 'daily' || raw === 'weekly' || raw === 'monthly' ? raw : null

export type TabDirection = 'down' | 'up'

export function useTabManagement() {
  const [activeTab, setActiveTab] = useState<TabType>(() => {
    try {
      return parseTab(localStorage.getItem('flowboard-active-tab') ?? '') ?? 'daily'
    } catch {
      return 'daily'
    }
  })

  const prevTabRef = useRef<TabType>(activeTab)
  const [direction, setDirection] = useState<TabDirection>('down')

  const changeTab = useCallback((tab: TabType) => {
    const prevOrder = TAB_ORDER[prevTabRef.current]
    const nextOrder = TAB_ORDER[tab]
    setDirection(nextOrder > prevOrder ? 'down' : 'up')
    prevTabRef.current = tab
    setActiveTab(tab)
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem('flowboard-active-tab', activeTab)
    } catch {
      return
    }
  }, [activeTab])

  return {
    activeTab,
    setActiveTab: changeTab,
    direction,
  }
}
