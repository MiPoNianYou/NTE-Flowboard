import { motion } from 'motion/react'
import { Check, Globe } from 'lucide-react'
import type { ServerRegion } from '../../../shared/data/checklistData'
import { cn } from '../../../shared/ui/cn'
import { SPRING } from '../../../shared/ui/motion'
import { Card } from '../../../shared/ui/base/Card'
import { useSettings } from '../context/SettingsContext'
import { useLocalUiPreferences } from '../../../shared/context/LocalUiPreferencesContext'
import { useTranslation } from 'react-i18next'

const SERVER_REGIONS: [ServerRegion, string][] = [
  ['asia', 'UTC+8 (固定)'],
  ['america', 'UTC-5 (EST) / UTC-4 (EDT)'],
  ['europe', 'UTC+1 (CET) / UTC+2 (CEST)'],
]

interface SettingsServerProps {
  mobile?: boolean
}

export function SettingsServer({ mobile = false }: SettingsServerProps) {
  const { t } = useTranslation()
  const { settings, updateSettings } = useSettings()
  const { locale, timeFormat } = useLocalUiPreferences()
  const resetTime = new Intl.DateTimeFormat(locale, {
    hour: 'numeric',
    minute: '2-digit',
    hour12: timeFormat === '12h',
    timeZone: 'UTC',
  }).format(new Date(Date.UTC(2020, 0, 1, 5)))

  const regionRows = SERVER_REGIONS.map(([region, description]) => {
    const isSelected = settings.serverRegion === region
    const regionName = t(`settings.server.${region}`)
    const regionDescription =
      region === 'asia' ? `UTC+8 (${t('settings.server.fixed')})` : description
    const icon = (
      <Globe
        aria-hidden="true"
        className={cn('flex-shrink-0 text-text-muted', mobile ? 'size-4' : 'size-5')}
      />
    )
    const details = mobile ? (
      <span className="min-w-0 flex-1">
        <span className="block text-footnote font-medium">{regionName}</span>
        <span className="mt-0.5 block text-xs text-text-secondary">{regionDescription}</span>
      </span>
    ) : (
      <div className="flex-1">
        <p className={cn('text-sm font-medium', isSelected ? 'text-primary' : 'text-text-primary')}>
          {regionName}
        </p>
        <p className="text-xs text-text-secondary">{regionDescription}</p>
      </div>
    )

    if (mobile) {
      return (
        <button
          key={region}
          type="button"
          onClick={() => updateSettings({ serverRegion: region })}
          aria-pressed={isSelected}
          className={cn(
            'flex min-h-16 w-full items-center gap-3 px-4 py-3 text-left hover:bg-surface-hover',
            isSelected && 'text-primary',
          )}
        >
          {icon}
          {details}
          {isSelected && <Check className="size-4 flex-shrink-0" aria-hidden="true" />}
        </button>
      )
    }

    return (
      <motion.button
        key={region}
        type="button"
        onClick={() => updateSettings({ serverRegion: region })}
        aria-pressed={isSelected}
        initial={false}
        animate={{
          opacity: isSelected ? 1 : 0.6,
          boxShadow: isSelected ? '0 4px 12px rgba(0,0,0,0.25)' : '0 0 0 0 transparent',
          zIndex: isSelected ? 1 : 0,
        }}
        transition={SPRING}
        className={cn(
          'w-full flex items-center gap-3 px-3 py-3 text-left rounded-control',
          isSelected
            ? 'bg-primary-soft border border-primary/30'
            : 'bg-surface border border-border',
        )}
      >
        {icon}
        {details}
      </motion.button>
    )
  })

  return (
    <div className="space-y-4">
      {mobile ? (
        <Card variant="surface" className="overflow-hidden p-0 divide-y divide-border">
          {regionRows}
        </Card>
      ) : (
        <div className="space-y-2">{regionRows}</div>
      )}
      <Card variant={mobile ? 'surface' : undefined} className="px-4 py-3">
        <p className="text-xs text-text-secondary leading-relaxed">
          {t('settings.server.resetSchedule', { time: resetTime })}
          <br />
          <span className="text-text-muted">{t('settings.server.timezoneNote')}</span>
        </p>
      </Card>
    </div>
  )
}
