import { useCallback, useEffect, useRef, useState } from 'react'
import type { TabType } from '../types'
import { migrateLegacyStorageValue } from '../utils/legacyStorageMigration'
import {
  reportLegacyStorageConflict,
  reportLegacyStorageFailure,
} from '../utils/legacyStorageEvents'

type HeightMap = Map<string, number>

const STORAGE_KEY = 'flowboard-item-heights'
const SAVE_DEBOUNCE = 500

function parseHeights(raw: string): Record<string, Record<string, number>> | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const result: Record<string, Record<string, number>> = {}
  for (const tab of ['daily', 'weekly', 'monthly']) {
    const values = (parsed as Record<string, unknown>)[tab]
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue
    const normalized: Record<string, number> = {}
    for (const [id, height] of Object.entries(values)) {
      if (typeof height === 'number' && Number.isFinite(height)) normalized[id] = Math.round(height)
    }
    if (Object.keys(normalized).length > 0) result[tab] = normalized
  }
  return result
}

function loadCache(): Map<TabType, HeightMap> {
  const maps = new Map<TabType, HeightMap>()
  try {
    migrateLegacyStorageValue(localStorage, {
      currentKey: STORAGE_KEY,
      legacyKey: 'nte-item-heights',
      parse: parseHeights,
      serialize: JSON.stringify,
      equals: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      onConflict: reportLegacyStorageConflict,
      onFailure: reportLegacyStorageFailure,
    })
    const raw = localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const parsedValue = parseHeights(raw)
      if (!parsedValue) {
        const backupKey = `${STORAGE_KEY}-corrupted-backup`
        localStorage.setItem(backupKey, raw)
        if (localStorage.getItem(backupKey) !== raw) throw new Error('height backup failed')
      }
      const parsed = parsedValue ?? {}
      for (const tab of ['daily', 'weekly', 'monthly'] as TabType[]) {
        if (parsed[tab]) {
          const map = new Map<string, number>()
          for (const [id, height] of Object.entries(parsed[tab])) {
            map.set(id, height)
          }
          maps.set(tab, map)
        }
      }
    }
  } catch {
    void 0
  }
  return maps
}

interface UseItemHeightsResult {
  reportHeight: (id: string, height: number) => void
  getHeight: (id: string) => number | undefined
}

export function useItemHeights(activeTab: TabType): UseItemHeightsResult {
  const cacheRef = useRef<Map<TabType, HeightMap> | null>(null)
  if (cacheRef.current === null) cacheRef.current = loadCache()
  const cache = cacheRef.current
  const pendingHeightsRef = useRef(new Map<TabType, HeightMap>())
  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [, forceUpdate] = useState(0)

  const flushPendingHeights = useCallback(() => {
    if (pendingHeightsRef.current.size === 0) return
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      const data = (raw ? parseHeights(raw) : null) ?? {}
      for (const [tab, heights] of pendingHeightsRef.current) {
        const tabHeights = (data[tab] ??= {})
        for (const [id, height] of heights) {
          tabHeights[id] = height
        }
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data))
      pendingHeightsRef.current.clear()
    } catch {
      void 0
    }
  }, [])

  const scheduleSave = useCallback(() => {
    if (saveTimerRef.current !== null) clearTimeout(saveTimerRef.current)
    saveTimerRef.current = setTimeout(() => {
      saveTimerRef.current = null
      flushPendingHeights()
    }, SAVE_DEBOUNCE)
  }, [flushPendingHeights])

  useEffect(
    () => () => {
      if (saveTimerRef.current !== null) {
        clearTimeout(saveTimerRef.current)
        saveTimerRef.current = null
        flushPendingHeights()
      }
    },
    [flushPendingHeights],
  )

  const getMap = useCallback(
    (tab: TabType): HeightMap => {
      let map = cache.get(tab)
      if (!map) {
        map = new Map()
        cache.set(tab, map)
      }
      return map
    },
    [cache],
  )

  const reportHeight = useCallback(
    (id: string, height: number) => {
      const map = getMap(activeTab)
      const prev = map.get(id)
      if (prev === undefined || Math.abs(prev - height) > 1) {
        map.set(id, Math.round(height))
        let pending = pendingHeightsRef.current.get(activeTab)
        if (!pending) {
          pending = new Map()
          pendingHeightsRef.current.set(activeTab, pending)
        }
        pending.set(id, Math.round(height))
        scheduleSave()
        forceUpdate((n) => n + 1)
      }
    },
    [activeTab, getMap, scheduleSave],
  )

  const getHeight = useCallback(
    (id: string): number | undefined => {
      return getMap(activeTab).get(id)
    },
    [activeTab, getMap],
  )

  return { reportHeight, getHeight }
}
