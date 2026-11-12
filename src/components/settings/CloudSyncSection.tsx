import { useEffect, memo } from 'react'
import { CloudSyncSetup } from './CloudSyncSetup'
import { CloudSyncStatus } from './CloudSyncStatus'
import type { CloudSyncState } from '../../hooks/useSupabaseSync'

type CloudSyncSectionProps = CloudSyncState & { mobile?: boolean }

export const CloudSyncSection = memo(function CloudSyncSection({
  syncStatus,
  lastSyncTime,
  syncError,
  isConfigured,
  hasPendingLocalChanges = false,
  backgroundSyncStatus = 'ready',
  requiresDatabaseUpgrade = false,
  onSetupSupabase,
  onTriggerSync,
  onTeardownSupabase,
  onClearSyncError,
  mobile = false,
}: CloudSyncSectionProps) {
  useEffect(() => {
    return () => {
      onClearSyncError?.()
    }
  }, [onClearSyncError])

  if (!isConfigured) {
    return <CloudSyncSetup onSetupSupabase={onSetupSupabase} mobile={mobile} />
  }

  return (
    <CloudSyncStatus
      syncStatus={syncStatus}
      lastSyncTime={lastSyncTime}
      syncError={syncError}
      hasPendingLocalChanges={hasPendingLocalChanges}
      backgroundSyncStatus={backgroundSyncStatus}
      requiresDatabaseUpgrade={requiresDatabaseUpgrade}
      onTriggerSync={onTriggerSync}
      onTeardownSupabase={onTeardownSupabase}
      mobile={mobile}
    />
  )
})
