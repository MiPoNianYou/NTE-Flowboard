import { useMemo } from 'react'
import { MotionConfig } from 'motion/react'
import { useChecklist } from '../features/checklist/hooks/useChecklist'
import { useCloudSync } from '../features/cloud-synchronization/hooks/useCloudSync'
import { useTabManagement } from '../features/checklist/hooks/useTabManagement'
import { useIsMobile } from '../shared/hooks/useIsMobile'
import { useLocalUiPreferences } from '../shared/context/LocalUiPreferencesContext'
import { SettingsContext } from '../features/settings/context/SettingsContext'

import { useNextResetLabel } from '../features/checklist/hooks/useNextResetLabel'
import { TabSwitch } from '../features/checklist/ui/TabSwitch'
import { ProgressCard } from '../features/checklist/ui/ProgressCard'
import { HiddenSection } from '../features/checklist/ui/HiddenSection'
import { ChecklistPanel } from '../features/checklist/ui/ChecklistPanel'
import { AddItemForm } from '../features/checklist/ui/AddItemForm'
import { Header } from './Header'
import { ErrorBoundary } from '../shared/ui/base/ErrorBoundary'
import { StorageToast } from '../shared/ui/StorageToast'
import { Badge } from '../shared/ui/base/Badge'
import { useTranslation } from 'react-i18next'
import type { RestoreDefaultsControls } from '../features/checklist/checklistContracts'
import { useNotifications } from '../features/notifications/hooks/useNotifications'

function AppContent() {
  const { t, i18n } = useTranslation()
  const { hiddenSectionOpen: isHiddenSectionOpen, setHiddenSectionOpen: setIsHiddenSectionOpen } =
    useLocalUiPreferences()

  const {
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
    hasRestoreBackup,
    hasChangesSinceRestore,
    importFullData,
    syncPort: checklistSyncPort,
  } = useChecklist()

  const cloudSyncProps = useCloudSync({
    data,
    syncPort: checklistSyncPort,
  })
  const notificationLocale = i18n.resolvedLanguage === 'en-US' ? 'en-US' : 'zh-CN'
  const notificationProps = useNotifications(data, settings.serverRegion, notificationLocale)
  const restoreDefaultsControls = useMemo<RestoreDefaultsControls>(
    () => ({
      onRestoreDefaults: restoreDefaultChecklists,
      onUndoRestoreDefaults: undoRestoreDefaultChecklists,
      hasRestoreBackup,
      hasChangesSinceRestore,
    }),
    [
      hasChangesSinceRestore,
      hasRestoreBackup,
      restoreDefaultChecklists,
      undoRestoreDefaultChecklists,
    ],
  )

  const { setActiveTab, activeTab, direction } = useTabManagement()
  const isMobile = useIsMobile()

  const currentItems = useMemo(() => data[activeTab], [data, activeTab])
  const visibleItems = useMemo(() => currentItems.filter((item) => !item.isHidden), [currentItems])
  const hiddenItems = useMemo(() => currentItems.filter((item) => item.isHidden), [currentItems])
  const { completedCount, totalCount, isAllDone } = useMemo(() => {
    const completed = visibleItems.filter((item) => item.isCompleted).length
    const total = visibleItems.length
    return {
      completedCount: completed,
      totalCount: total,
      isAllDone: total > 0 && completed === total,
    }
  }, [visibleItems])

  const nextResetLabel = useNextResetLabel({
    activeTab: activeTab,
    serverRegion: settings.serverRegion,
  })

  const checklistPanelProps = {
    visibleItems,
    activeTab,
    direction,
    isAutoMoveEnabled: settings.isAutoMoveEnabled,
    onToggle: toggleItem,
    onEdit: editItem,
    onDelete: removeItem,
    onHide: hideItem,
    onReorder: reorderItem,
    shouldConfirmDelete: settings.shouldConfirmDelete,
  }
  const hiddenSectionProps = {
    hiddenItems,
    activeTab,
    direction,
    onShowItem: showItem,
    onDelete: removeItem,
    shouldConfirmDelete: settings.shouldConfirmDelete,
    isOpen: isHiddenSectionOpen,
    onToggle: () => setIsHiddenSectionOpen(!isHiddenSectionOpen),
  }

  return (
    <SettingsContext.Provider
      value={{ settings, updateSettings, uiPreferences, updateUiPreferences }}
    >
      <StorageToast />

      <div className="relative min-h-[100dvh] flex flex-col page-gradient">
        <div className="relative max-w-lg md:max-w-[1280px] mx-auto px-4 py-5 sm:px-6 sm:py-12 md:py-10 flex-1 w-full">
          <Header
            data={data}
            onManualReset={manualReset}
            restoreDefaultsControls={restoreDefaultsControls}
            onImport={importFullData}
            cloudSyncProps={cloudSyncProps}
            notificationProps={notificationProps}
          />

          {isMobile ? (
            <div className="flex flex-col gap-3">
              <TabSwitch activeTab={activeTab} onTabChange={setActiveTab} />
              <ProgressCard
                activeTab={activeTab}
                completedCount={completedCount}
                totalCount={totalCount}
                isAllDone={isAllDone}
                nextResetLabel={nextResetLabel}
              />
              <AddItemForm tab={activeTab} onAdd={addItem} />
              <ChecklistPanel {...checklistPanelProps} />
              <HiddenSection {...hiddenSectionProps} />
            </div>
          ) : (
            <div className="flex flex-row gap-6 items-start lg:gap-8">
              <div className="space-y-5 w-[280px] lg:w-[320px]">
                <TabSwitch activeTab={activeTab} onTabChange={setActiveTab} />
                <AddItemForm tab={activeTab} onAdd={addItem} />
                <ProgressCard
                  activeTab={activeTab}
                  completedCount={completedCount}
                  totalCount={totalCount}
                  isAllDone={isAllDone}
                  nextResetLabel={nextResetLabel}
                />
                <HiddenSection {...hiddenSectionProps} />
              </div>
              <div className="flex-1 sticky top-8 lg:top-10 min-w-0">
                <ChecklistPanel
                  {...checklistPanelProps}
                  emptyAction={<Badge variant="primary">{t('checklist.emptyAction')}</Badge>}
                />
              </div>
            </div>
          )}
        </div>
      </div>
    </SettingsContext.Provider>
  )
}

export default function App() {
  return (
    <MotionConfig reducedMotion="user">
      <ErrorBoundary>
        <AppContent />
      </ErrorBoundary>
    </MotionConfig>
  )
}
