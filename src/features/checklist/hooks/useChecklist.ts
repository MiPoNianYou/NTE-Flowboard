import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import type { ChecklistSettings, ChecklistUiPreferences } from '../../../shared/data/checklistData'
import type { TabType } from '../checklistContracts'
import { MS } from '../../../shared/platform/timing'
import { createChecklistController, type ChecklistController } from '../model/checklistController'
import { createChecklistStorageAdapter } from '../persistence/storage'
import { useVisibilityInterval } from '../../../shared/hooks/useVisibilityInterval'
import { generateId } from '../model/id'
import { toastBus } from '../../../shared/ui/toastBus'
import { createDefaultChecklistData } from '../model/defaultData'
import { getEffectiveLocale } from '../../../shared/platform/storage/localUiPreferences'
import { createChecklistRestoreSessionStore } from '../persistence/checklistRestoreBackup'
import { cleanupRegistry } from '../model/tagColors'
import i18n from '../../../shared/i18n/index'

export function useChecklist() {
  const controllerRef = useRef<ChecklistController | null>(null)
  if (!controllerRef.current) {
    const initialData = (() => {
      const adapter = createChecklistStorageAdapter({
        createDefaultData: () => createDefaultChecklistData(getEffectiveLocale()),
      })
      const loaded = adapter.load()
      if (loaded.error) {
        toastBus.emit(i18n.t('storage.loadFailed'), 'error', i18n.t('storage.loadFailedTitle'))
      }
      const controller = createChecklistController({
        initialData: loaded.snapshot.data,
        adapter,
        restoreStore: createChecklistRestoreSessionStore(),
        createDefaultContent: (now) => {
          const defaults = createDefaultChecklistData(getEffectiveLocale())
          const timestamp = now.toISOString()
          return {
            daily: defaults.daily,
            weekly: defaults.weekly,
            monthly: defaults.monthly,
            lastDailyReset: timestamp,
            lastWeeklyReset: timestamp,
            lastMonthlyReset: timestamp,
          }
        },
        onConflict: (count) =>
          toastBus.emit(
            i18n.t('checklist.conflictSkipped', { count }),
            'error',
            i18n.t('checklist.conflictTitle'),
          ),
      })
      controller.applyDueResets(new Date())
      return controller
    })()
    controllerRef.current = initialData
  }

  const controller = controllerRef.current
  const data = useSyncExternalStore(
    controller.subscribe,
    controller.getSnapshot,
    controller.getSnapshot,
  )
  const restoreState = useSyncExternalStore(
    controller.subscribe,
    controller.getRestoreState,
    controller.getRestoreState,
  )

  useEffect(() => {
    const allTags = [...data.daily, ...data.weekly, ...data.monthly].flatMap((item) => item.tags)
    cleanupRegistry(allTags)
  }, [data])

  useEffect(() => {
    void controller.start()
    const handleBeforeUnload = () => controller.flushNow()
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
      controller.stop()
    }
  }, [controller])

  useVisibilityInterval(() => controller.applyDueResets(new Date()), MS.RESET_POLL)

  const settings: ChecklistSettings = data.settings
  const uiPreferences: ChecklistUiPreferences = data.uiPreferences

  const updateSettings = controller.updateSettings
  const updateUiPreferences = controller.updateUiPreferences
  const toggleItem = controller.toggleItem
  const addItem = useCallback(
    (tab: TabType, text: string, tags: string[]) =>
      controller.addItem(tab, {
        id: generateId(),
        text,
        isCompleted: false,
        isHidden: false,
        order: 0,
        tags,
      }),
    [controller],
  )
  const editItem = controller.editItem
  const removeItem = controller.removeItem
  const hideItem = useCallback(
    (tab: TabType, id: string) => controller.setItemHidden(tab, id, true),
    [controller],
  )
  const showItem = useCallback(
    (tab: TabType, id: string) => controller.setItemHidden(tab, id, false),
    [controller],
  )
  const reorderItem = controller.reorderItem
  const manualReset = useCallback(
    (tab: TabType) => controller.manualReset(tab, new Date()),
    [controller],
  )
  const restoreDefaultChecklists = controller.restoreDefaults
  const undoRestoreDefaultChecklists = controller.undoRestore
  const discardRestoreDefaultChecklists = controller.discardRestore
  const importFullData = controller.replaceData

  return {
    data,
    settings,
    updateSettings,
    uiPreferences,
    updateUiPreferences,
    toggleItem,
    addItem,
    editItem,
    removeItem,
    hideItem,
    showItem,
    reorderItem,
    manualReset,
    restoreDefaultChecklists,
    undoRestoreDefaultChecklists,
    discardRestoreDefaultChecklists,
    hasRestoreBackup: restoreState.hasRestoreBackup,
    hasChangesSinceRestore: restoreState.hasChangesSinceRestore,
    importFullData,
    persistenceStatus: controller.getPersistenceStatus(),
    persistenceError: controller.getPersistenceError(),
    syncPort: controller.syncPort,
  }
}
