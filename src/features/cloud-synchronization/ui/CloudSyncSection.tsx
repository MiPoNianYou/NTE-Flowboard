import { useEffect, memo } from 'react'
import { CloudSyncSetup } from './CloudSyncSetup'
import { CloudSyncStatus } from './CloudSyncStatus'
import type { CloudSyncViewState } from '../cloudSyncContracts'

type CloudSyncSectionProps = CloudSyncViewState & { mobile?: boolean }

export const CloudSyncSection = memo(function CloudSyncSection({
  isConfigured,
  recoveryStatus = 'none',
  recoveryRemoteUpdatedAt = null,
  onSetupSupabase,
  onClearSyncError,
  mobile = false,
  ...status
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
      {...status}
      recoveryStatus={recoveryStatus}
      recoveryRemoteUpdatedAt={recoveryRemoteUpdatedAt}
      mobile={mobile}
    />
  )
})
