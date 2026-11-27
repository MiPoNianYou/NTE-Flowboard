import { memo } from 'react'
import type { TabType } from '../checklistContracts'
import { cn } from '../../../shared/ui/cn'
import { ProgressRing } from './ProgressRing'
import { Card } from '../../../shared/ui/base/Card'
import { Badge } from '../../../shared/ui/base/Badge'
import { useTranslation } from 'react-i18next'

interface ProgressCardProps {
  activeTab: TabType
  completedCount: number
  totalCount: number
  isAllDone: boolean
  nextResetLabel: string
}

export const ProgressCard = memo(function ProgressCard({
  activeTab,
  completedCount,
  totalCount,
  isAllDone,
  nextResetLabel,
}: ProgressCardProps) {
  const { t } = useTranslation()
  const title = t(`progress.${activeTab}`)

  return (
    <Card
      variant="surface"
      radius="panel"
      className={cn('p-4 md:p-5', isAllDone && 'border-success/30')}
    >
      <div className="flex items-center gap-4">
        <div className="flex-1 min-w-0">
          <div className="flex flex-col justify-center h-20">
            <h2 className="text-sm font-medium text-text-primary">{title}</h2>
            <p className="text-xs text-text-secondary mt-0.5">
              {t('progress.completed', { completed: completedCount, total: totalCount })}
            </p>
            <p className="text-xs text-text-muted mt-0.5">{nextResetLabel}</p>
            {isAllDone && (
              <Badge variant="success" className="animate-pulse mt-1.5 self-start">
                {t('progress.allDone')}
              </Badge>
            )}
          </div>
        </div>
        <ProgressRing completed={completedCount} total={totalCount} />
      </div>
    </Card>
  )
})
