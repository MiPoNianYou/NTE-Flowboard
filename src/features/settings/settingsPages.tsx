import type { ChangeEvent, ReactNode, RefObject } from 'react'
import { Bell, Cloud, Database, Globe, Settings2, type LucideIcon } from 'lucide-react'
import type { NotificationSettingsProps } from '../notifications/notificationContracts'
import type { ServerRegion } from '../../shared/data/checklistData'
import type { TabType } from '../checklist/checklistContracts'
import type { CloudSyncViewState } from '../cloud-synchronization/cloudSyncContracts'
import { CloudSyncSection } from '../cloud-synchronization/ui/CloudSyncSection'
import { SettingsNotifications } from '../notifications/ui/SettingsNotifications'
import type { RestoreDefaultsControls } from '../checklist/checklistContracts'
import { SettingsData } from './ui/SettingsData'
import { SettingsGeneral } from './ui/SettingsGeneral'
import { SettingsServer } from './ui/SettingsServer'

export interface SettingsPageContext {
  serverRegion: ServerRegion
  cloudSyncProps?: CloudSyncViewState
  notificationProps?: NotificationSettingsProps
  settingsDataProps: {
    onManualReset: (tab: TabType) => void
    restoreDefaultsControls: RestoreDefaultsControls
    isCloudConfigured: boolean
    onExport: () => void
    onImportFile: (event: ChangeEvent<HTMLInputElement>) => void
    fileInputRef: RefObject<HTMLInputElement | null>
    isImportError: boolean
    isImportSuccess: boolean
    isExportSuccess: boolean
  }
}

export interface SettingsPageAvailabilityContext {
  notificationProps?: NotificationSettingsProps
}

export interface SettingsPageDescriptor<Id extends string = string> {
  id: Id
  labelKey: string
  icon: LucideIcon
  isDefault?: boolean
  isVisible: (context: SettingsPageAvailabilityContext) => boolean
  getStatusLabel?: (
    context: SettingsPageContext,
    translate: (key: string) => string,
  ) => string | undefined
  render: (context: SettingsPageContext, mobile: boolean) => ReactNode
}

const settingsPageDefinitions = [
  {
    id: 'general',
    labelKey: 'settings.nav.general',
    icon: Settings2,
    isDefault: true,
    isVisible: () => true,
    render: () => <SettingsGeneral />,
  },
  {
    id: 'server',
    labelKey: 'settings.nav.server',
    icon: Globe,
    isVisible: () => true,
    getStatusLabel: ({ serverRegion }, translate) => translate(`settings.server.${serverRegion}`),
    render: (_, mobile) => <SettingsServer mobile={mobile} />,
  },
  {
    id: 'cloud',
    labelKey: 'settings.nav.cloud',
    icon: Cloud,
    isVisible: () => true,
    getStatusLabel: ({ cloudSyncProps }, translate) =>
      cloudSyncProps?.isConfigured
        ? translate('settings.status.connected')
        : translate('settings.status.notConfigured'),
    render: ({ cloudSyncProps }, mobile) =>
      cloudSyncProps ? (
        mobile ? (
          <CloudSyncSection {...cloudSyncProps} mobile />
        ) : (
          <div className="space-y-4">
            <CloudSyncSection {...cloudSyncProps} />
          </div>
        )
      ) : null,
  },
  {
    id: 'notifications',
    labelKey: 'settings.nav.notifications',
    icon: Bell,
    isVisible: ({ notificationProps }) => Boolean(notificationProps),
    getStatusLabel: ({ notificationProps }, translate) =>
      notificationProps
        ? translate(`notifications.navStatus.${notificationProps.status}`)
        : undefined,
    render: ({ notificationProps }) =>
      notificationProps ? <SettingsNotifications notification={notificationProps} /> : null,
  },
  {
    id: 'data',
    labelKey: 'settings.nav.data',
    icon: Database,
    isVisible: () => true,
    render: ({ settingsDataProps }, mobile) => (
      <SettingsData {...settingsDataProps} mobile={mobile} />
    ),
  },
] as const satisfies readonly SettingsPageDescriptor[]

export type SubPage = (typeof settingsPageDefinitions)[number]['id']

export const SETTINGS_PAGES: readonly SettingsPageDescriptor<SubPage>[] = settingsPageDefinitions

export function getSettingsPage(id: SubPage): SettingsPageDescriptor<SubPage> {
  const page = SETTINGS_PAGES.find((candidate) => candidate.id === id)
  if (!page) throw new Error(`Unknown settings page: ${id}`)
  return page
}

export function getDefaultSettingsPage(): SettingsPageDescriptor<SubPage> {
  const page = SETTINGS_PAGES.find((candidate) => candidate.isDefault)
  if (!page) throw new Error('No default settings page configured')
  return page
}

export function getVisibleSettingsPages(context: SettingsPageAvailabilityContext) {
  return SETTINGS_PAGES.filter((page) => page.isVisible(context))
}
