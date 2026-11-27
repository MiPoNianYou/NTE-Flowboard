import { useState, useEffect, useId, useRef } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { motion, AnimatePresence } from 'motion/react'
import {
  AlertCircle,
  ChevronDown,
  CloudAlert,
  CloudCheck,
  CloudOff,
  FileUp,
  LogOut,
  RefreshCw,
  TriangleAlert,
} from 'lucide-react'
import type { CloudSyncRecoveryStatus, SyncStatus } from '../cloudSyncContracts'
import { cn } from '../../../shared/ui/cn'
import { APPLE_EASE } from '../../../shared/ui/motion'
import { useLocalUiPreferences } from '../../../shared/context/LocalUiPreferencesContext'
import { Button } from '../../../shared/ui/base/Button'
import { Card } from '../../../shared/ui/base/Card'
import { StatusMessage } from '../../../shared/ui/base/StatusMessage'
import { SettingRow } from '../../../shared/ui/SettingRow'
import { SqlCodeBlock } from './SqlCodeBlock'
import type {
  CloudBackgroundSyncStatus,
  CloudSynchronizationCommandResult,
} from '../cloudSynchronization'
import { BACKGROUND_SYNC_PATCH_SQL } from '../cloudSyncSql'
interface CloudSyncStatusProps {
  syncStatus: SyncStatus
  backgroundSyncStatus: CloudBackgroundSyncStatus
  lastSyncTime: string | null
  syncError: string | null
  hasPendingLocalChanges: boolean
  requiresDatabaseUpgrade: boolean
  recoveryStatus: CloudSyncRecoveryStatus
  recoveryRemoteUpdatedAt: string | null
  onTriggerSync: () => Promise<CloudSynchronizationCommandResult>
  onRetryQueuedOrder?: () => Promise<void>
  onTeardownSupabase: () => Promise<CloudSynchronizationCommandResult>
  onRecoverPending?: () => Promise<CloudSynchronizationCommandResult>
  mobile?: boolean
}

const backgroundSyncPresentation = {
  inactive: ['ready', CloudCheck],
  ready: ['ready', CloudCheck],
  checking: ['checking', RefreshCw],
  pending: ['pending', RefreshCw],
  error: ['error', CloudAlert],
  conflict: [null, CloudAlert, true],
  'upgrade-required': ['upgradeRequired', CloudAlert, true],
  'capability-unknown': ['capabilityUnknown', CloudAlert, true],
  'preserved-other-project': ['preservedOtherProject', CloudAlert, true],
  'preserved-pending': ['preservedPending', CloudAlert, true],
  unsupported: ['unsupported', CloudOff],
  blocked: ['blocked', CloudOff, true],
} as const satisfies Record<CloudBackgroundSyncStatus, readonly unknown[]>

function getBackgroundSyncPresentation(status: CloudBackgroundSyncStatus, t: TFunction) {
  const [key, Icon, warning] = backgroundSyncPresentation[status]
  return {
    label: t(key ? `cloud.backgroundSync.${key}` : 'sync.conflict'),
    Icon,
    pending: Icon === RefreshCw,
    warning,
  }
}

function formatSyncTime(
  isoString: string | null,
  locale: string,
  timeFormat: '24h' | '12h',
  t: TFunction,
): string {
  if (!isoString) return t('cloud.never')
  try {
    const date = new Date(isoString)
    const now = new Date()
    const diffMs = now.getTime() - date.getTime()
    const diffMin = Math.floor(diffMs / 60000)
    if (diffMin < 1) return t('cloud.justNow')
    if (diffMin < 60) return t('cloud.minutesAgo', { count: diffMin })
    const diffHrs = Math.floor(diffMin / 60)
    if (diffHrs < 24) return t('cloud.hoursAgo', { count: diffHrs })
    return new Intl.DateTimeFormat(locale, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: timeFormat === '12h',
    }).format(date)
  } catch {
    return t('common.unknown')
  }
}

const syncStatePresentation = {
  connecting: ['connecting', 'connectingSummary', RefreshCw, 'info'],
  syncing: ['statusSyncing', 'syncingSummary', RefreshCw, 'info'],
  connected: ['statusConnected', 'dataUpToDate', CloudCheck, 'primary'],
  disconnected: ['statusDisconnected', 'disconnectedSummary', CloudOff, 'muted'],
  error: ['statusError', 'errorSummary', CloudAlert, 'danger'],
  pending: ['recovery.pendingStatus', 'recovery.pendingSummary', CloudAlert, 'warning'],
  conflict: ['recovery.conflictStatus', 'recovery.conflictSummary', CloudAlert, 'danger'],
} as const

function getSyncPresentation(
  syncStatus: SyncStatus,
  isSyncing: boolean,
  recoveryStatus: CloudSyncRecoveryStatus,
  t: TFunction,
) {
  const state = recoveryStatus !== 'none' ? recoveryStatus : isSyncing ? 'syncing' : syncStatus
  const [label, summary, Icon, tone] = syncStatePresentation[state]
  return {
    statusText: t(`cloud.${label}`),
    summaryText: t(`cloud.${summary}`),
    Icon,
    tone,
    isPending: Icon === RefreshCw,
  }
}

export function CloudSyncStatus({
  syncStatus,
  backgroundSyncStatus,
  lastSyncTime,
  syncError,
  hasPendingLocalChanges,
  requiresDatabaseUpgrade,
  recoveryStatus,
  recoveryRemoteUpdatedAt,
  onTriggerSync,
  onRetryQueuedOrder,
  onTeardownSupabase,
  onRecoverPending,
  mobile = false,
}: CloudSyncStatusProps) {
  const { t } = useTranslation()
  const { locale, timeFormat } = useLocalUiPreferences()
  const [isSyncing, setIsSyncing] = useState(false)
  const [isDisconnecting, setIsDisconnecting] = useState(false)
  const [isDisconnectExpanded, setIsDisconnectExpanded] = useState(false)
  const [isMobilePatchExpanded, setIsMobilePatchExpanded] = useState(false)
  const [isRecoveryActionPending, setIsRecoveryActionPending] = useState(false)
  const [recoveryError, setRecoveryError] = useState<string | null>(null)
  const mobilePatchContentId = useId()
  const disconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const isDisconnectHoveringRef = useRef(false)

  const clearDisconnectState = () => {
    if (isDisconnectHoveringRef.current) return
    if (disconnectTimerRef.current) {
      clearTimeout(disconnectTimerRef.current)
      disconnectTimerRef.current = null
    }
    setIsDisconnectExpanded(false)
  }

  useEffect(() => {
    return () => {
      if (disconnectTimerRef.current) clearTimeout(disconnectTimerRef.current)
    }
  }, [])

  const handleDisconnectClick = async () => {
    if (isDisconnecting) return
    if (isDisconnectExpanded) {
      if (disconnectTimerRef.current) {
        clearTimeout(disconnectTimerRef.current)
        disconnectTimerRef.current = null
      }
      setIsDisconnecting(true)
      try {
        const result = await onTeardownSupabase()
        if (result.ok) {
          setIsDisconnectExpanded(false)
          disconnectTimerRef.current = null
        }
      } finally {
        setIsDisconnecting(false)
      }
    } else {
      setIsDisconnectExpanded(true)
      disconnectTimerRef.current = setTimeout(clearDisconnectState, 3000)
    }
  }

  const handleDisconnectEnter = () => {
    isDisconnectHoveringRef.current = true
    if (disconnectTimerRef.current) {
      clearTimeout(disconnectTimerRef.current)
      disconnectTimerRef.current = null
    }
  }

  const handleDisconnectLeave = () => {
    isDisconnectHoveringRef.current = false
    if (isDisconnectExpanded) {
      disconnectTimerRef.current = setTimeout(clearDisconnectState, 3000)
    }
  }

  const hasSnapshotRecovery = recoveryStatus !== 'none'
  const retryOrder = !hasSnapshotRecovery && onRetryQueuedOrder
  const syncLabel = t(retryOrder ? 'cloud.retryQueuedOrder' : 'cloud.manualSync')
  const handleManualSync = async () => {
    if (hasSnapshotRecovery) return
    setIsSyncing(true)
    const start = Date.now()
    try {
      await (retryOrder || onTriggerSync)()
    } finally {
      const elapsed = Date.now() - start
      if (elapsed < 500) await new Promise((resolve) => setTimeout(resolve, 500 - elapsed))
      setIsSyncing(false)
    }
  }

  const handleRecoveryAction = async (
    action: (() => Promise<CloudSynchronizationCommandResult>) | undefined,
  ) => {
    if (!action || isRecoveryActionPending) return
    setRecoveryError(null)
    setIsRecoveryActionPending(true)
    try {
      const result = await action()
      if (!result.ok) setRecoveryError(result.error)
    } finally {
      setIsRecoveryActionPending(false)
    }
  }

  const syncPresentation = getSyncPresentation(syncStatus, isSyncing, recoveryStatus, t)
  const StatusIcon = syncPresentation.Icon
  const backgroundPresentation =
    isSyncing || hasSnapshotRecovery
      ? {
          label:
            recoveryStatus === 'conflict'
              ? t('cloud.recovery.conflictStatus')
              : recoveryStatus === 'pending'
                ? t('cloud.recovery.pendingStatus')
                : t('cloud.backgroundSync.manualSyncChecking'),
          Icon: hasSnapshotRecovery ? CloudAlert : RefreshCw,
          pending: isSyncing,
          warning: hasSnapshotRecovery,
        }
      : getBackgroundSyncPresentation(backgroundSyncStatus, t)
  const showSyncError =
    syncError && syncError !== backgroundPresentation.label && !syncPresentation.isPending
  const disconnectPresentation = isDisconnecting
    ? {
        label: t('cloud.disconnecting'),
        description: t('cloud.disconnectingDescription'),
        Icon: RefreshCw,
      }
    : isDisconnectExpanded
      ? {
          label: hasPendingLocalChanges
            ? t('cloud.disconnectPendingTitle')
            : t('cloud.disconnectWarningTitle'),
          description: hasPendingLocalChanges
            ? t('cloud.disconnectPendingDescription')
            : t('cloud.disconnectWarningDescription'),
          Icon: TriangleAlert,
        }
      : null
  const BackgroundIcon = disconnectPresentation?.Icon ?? backgroundPresentation.Icon
  const recoveryTime = recoveryRemoteUpdatedAt
    ? formatSyncTime(recoveryRemoteUpdatedAt, locale, timeFormat, t)
    : null

  return (
    <div className="space-y-4">
      <Card
        variant="surface"
        disableHoverScale={mobile}
        className={cn('overflow-hidden', mobile && 'mobile-settings-surface')}
      >
        <div className="flex items-center gap-4 px-5 py-5">
          <div
            className={cn(
              'flex size-12 flex-shrink-0 items-center justify-center rounded-control',
              syncPresentation.tone === 'info' && 'bg-info/15 text-info',
              syncPresentation.tone === 'primary' && 'bg-primary/15 text-primary',
              syncPresentation.tone === 'danger' && 'bg-danger/15 text-danger',
              syncPresentation.tone === 'muted' && 'bg-text-muted/15 text-text-muted',
            )}
          >
            <StatusIcon
              className={cn('size-5', syncPresentation.isPending && 'animate-spin')}
              aria-hidden="true"
            />
          </div>
          <div className="min-w-0 flex-1">
            <span
              className={cn(
                'inline-flex rounded-pill px-2 py-0.5 text-xs font-medium',
                syncPresentation.tone === 'info' && 'bg-info/15 text-info',
                syncPresentation.tone === 'primary' && 'bg-primary/15 text-primary',
                syncPresentation.tone === 'danger' && 'bg-danger/15 text-danger',
                syncPresentation.tone === 'muted' && 'bg-text-muted/15 text-text-secondary',
              )}
            >
              {syncPresentation.statusText}
            </span>
            <p className="mt-2 text-base font-semibold text-text-primary">
              {syncPresentation.summaryText}
            </p>
            <p className="mt-1 text-xs text-text-secondary">
              {t('cloud.lastSync', {
                time: formatSyncTime(lastSyncTime, locale, timeFormat, t),
              })}
            </p>
          </div>
        </div>
        <AnimatePresence initial={false}>
          {showSyncError && (
            <motion.div
              key="sync-error"
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{
                height: 0,
                opacity: 0,
                transition: {
                  height: { duration: 0.24, ease: APPLE_EASE },
                  opacity: { duration: 0.18, ease: APPLE_EASE },
                },
              }}
              transition={{
                height: { duration: 0.3, ease: APPLE_EASE },
                opacity: { duration: 0.22, ease: APPLE_EASE },
              }}
              className="w-full overflow-hidden"
            >
              <div className="px-5 pb-4">
                <StatusMessage
                  tone="danger"
                  mode="callout"
                  icon={<AlertCircle className="size-3.5" />}
                  className="px-3.5 py-2.5 gap-2.5"
                >
                  {syncError}
                </StatusMessage>
              </div>
            </motion.div>
          )}
        </AnimatePresence>
        {(!hasSnapshotRecovery || disconnectPresentation) && (
          <div className="border-t border-border">
            <SettingRow
              icon={BackgroundIcon}
              iconClassName={cn(
                disconnectPresentation && 'text-warning',
                !disconnectPresentation && backgroundPresentation.warning && 'text-warning',
                !disconnectPresentation && backgroundPresentation.pending && 'animate-spin',
              )}
              iconTestId={disconnectPresentation ? 'disconnect-warning-icon' : undefined}
              label={disconnectPresentation?.label ?? t('cloud.backgroundSync.title')}
              description={disconnectPresentation?.description ?? backgroundPresentation.label}
              className="px-4 py-3"
            />
          </div>
        )}
        <div className="flex w-full gap-2 border-t border-border p-3">
          <Button
            variant="primary-soft"
            onClick={handleManualSync}
            disabled={syncStatus === 'syncing' || isDisconnecting || hasSnapshotRecovery}
            isLoading={isSyncing}
            aria-label={syncLabel}
            className="flex-1 justify-center"
          >
            <RefreshCw className="size-[15px]" /> {syncLabel}
          </Button>
          <button
            className={cn(
              'danger-confirm-button danger-confirm-button--default',
              isDisconnectExpanded && 'expanded',
            )}
            onClick={handleDisconnectClick}
            onMouseEnter={handleDisconnectEnter}
            onMouseLeave={handleDisconnectLeave}
            aria-label={t('cloud.disconnect')}
            aria-busy={isDisconnecting}
            disabled={isDisconnecting}
          >
            <span className="sign">
              {isDisconnecting ? (
                <RefreshCw size={18} className="animate-spin" />
              ) : (
                <LogOut size={18} />
              )}
            </span>
            <span className="text danger-confirm-text">
              {isDisconnecting ? t('cloud.disconnecting') : t('cloud.confirmDisconnect')}
            </span>
          </button>
        </div>
      </Card>

      {hasSnapshotRecovery && (
        <Card
          variant="surface"
          disableHoverScale={mobile}
          className={cn(
            'space-y-3 px-4 py-4',
            mobile && 'mobile-settings-surface',
            recoveryStatus === 'conflict' && 'border-danger/30',
          )}
        >
          <div className="flex items-start gap-3">
            <div
              className={cn(
                'mt-0.5 flex size-8 flex-shrink-0 items-center justify-center rounded-control',
                recoveryStatus === 'conflict'
                  ? 'bg-danger/15 text-danger'
                  : 'bg-warning/15 text-warning',
              )}
            >
              <CloudAlert className="size-4" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-text-primary">
                {recoveryStatus === 'conflict'
                  ? t('cloud.recovery.conflictTitle')
                  : t('cloud.recovery.pendingTitle')}
              </p>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                {recoveryStatus === 'conflict'
                  ? t('cloud.recovery.conflictDescription')
                  : t('cloud.recovery.pendingDescription')}
              </p>
              {recoveryTime && (
                <p className="mt-1 text-xs text-text-secondary">
                  {t('cloud.recovery.remoteTime', { time: recoveryTime })}
                </p>
              )}
            </div>
          </div>
          {recoveryError && (
            <StatusMessage
              tone="danger"
              mode="callout"
              icon={<AlertCircle className="size-3.5" />}
              className="px-3.5 py-2.5 gap-2.5"
            >
              {recoveryError}
            </StatusMessage>
          )}
          <div className="flex flex-wrap gap-2">
            {(recoveryStatus === 'pending' || recoveryStatus === 'conflict') &&
              onRecoverPending && (
                <Button
                  variant="warning-soft"
                  onClick={() => void handleRecoveryAction(onRecoverPending)}
                  isLoading={isRecoveryActionPending}
                >
                  {recoveryStatus === 'conflict' ? (
                    <RefreshCw className="size-[15px]" />
                  ) : (
                    <FileUp className="size-[15px]" />
                  )}{' '}
                  {recoveryStatus === 'conflict'
                    ? t('cloud.recovery.retryWithLatestTimestamp')
                    : t('cloud.recovery.rebuild')}
                </Button>
              )}
          </div>
        </Card>
      )}

      {(backgroundSyncStatus === 'upgrade-required' || requiresDatabaseUpgrade) && (
        <Card
          variant="surface"
          disableHoverScale={mobile}
          className={cn(
            'px-4 text-xs leading-relaxed text-text-secondary',
            mobile ? 'py-0' : 'space-y-3 py-3',
            mobile && 'mobile-settings-surface',
          )}
        >
          {mobile && (
            <button
              type="button"
              onClick={() => setIsMobilePatchExpanded((expanded) => !expanded)}
              aria-expanded={isMobilePatchExpanded}
              aria-controls={mobilePatchContentId}
              className="flex min-h-14 w-full items-center justify-between gap-3 text-left text-text-primary"
            >
              <span className="text-sm font-semibold">{t('cloud.patchTitle')}</span>
              <ChevronDown
                aria-hidden="true"
                className={cn(
                  'size-4 flex-shrink-0 transition-transform duration-150',
                  !isMobilePatchExpanded && '-rotate-90',
                )}
              />
            </button>
          )}
          <div
            id={mobilePatchContentId}
            aria-hidden={mobile ? !isMobilePatchExpanded : undefined}
            inert={mobile ? !isMobilePatchExpanded : undefined}
            className={cn(
              'space-y-3',
              mobile && !isMobilePatchExpanded && 'hidden',
              mobile && isMobilePatchExpanded && 'mobile-settings-divider py-3',
            )}
          >
            <div>
              <p className="text-sm font-semibold text-text-primary mb-1">
                {t('cloud.patchTitle')}
              </p>
              <p>{t('cloud.patchDescription')}</p>
            </div>

            <SqlCodeBlock
              label={t('cloud.patchSqlLabel')}
              copyLabel={t('cloud.copyPatchSql')}
              content={BACKGROUND_SYNC_PATCH_SQL}
            />
          </div>
        </Card>
      )}
    </div>
  )
}
