import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { SettingsNav } from '../../../../src/features/settings/ui/SettingsNav'
import type { SettingsPageContext } from '../../../../src/features/settings/settingsPages'
import i18n from '../../../../src/shared/i18n/index'

const pageContext: SettingsPageContext = {
  serverRegion: 'asia',
  cloudSyncProps: {
    syncStatus: 'connected',
    lastSyncTime: null,
    syncError: null,
    isConfigured: true,
    hasPendingLocalChanges: false,
    backgroundSyncStatus: 'ready',
    requiresDatabaseUpgrade: false,
    onSetupSupabase: vi.fn(),
    onTriggerSync: vi.fn(),
    onTeardownSupabase: vi.fn(),
    onClearSyncError: vi.fn(),
  },
  notificationProps: undefined,
  settingsDataProps: {
    onManualReset: vi.fn(),
    restoreDefaultsControls: {
      onRestoreDefaults: async () => 'success',
      onUndoRestoreDefaults: async () => 'success',
      hasRestoreBackup: false,
      hasChangesSinceRestore: false,
    },
    isCloudConfigured: true,
    onExport: vi.fn(),
    onImportFile: vi.fn(),
    fileInputRef: { current: null },
    isImportError: false,
    isImportSuccess: false,
    isExportSuccess: false,
  },
}

const availabilityContext = { notificationProps: undefined }
const configuredAvailabilityContext = {
  notificationProps: {
    status: 'enabled' as const,
    preferences: { beforeResetEnabled: true, resetEnabled: true, leadHours: 6 as const },
    error: null,
    testCountdownSeconds: 0,
    isTestSending: false,
    lastTestSucceeded: false,
    testFailed: false,
    updatePreferences: vi.fn(),
    enable: vi.fn(),
    disable: vi.fn(),
    refresh: vi.fn(),
    sendTest: vi.fn(),
  },
}

describe('SettingsNav', () => {
  const mockOnTabChange = vi.fn()

  it('renders the independent page order, statuses, and active page', () => {
    render(
      <SettingsNav
        activeTab="cloud"
        onTabChange={mockOnTabChange}
        pageContext={{
          ...pageContext,
          notificationProps: configuredAvailabilityContext.notificationProps,
        }}
        availabilityContext={configuredAvailabilityContext}
      />,
    )

    ;['general', 'server', 'cloud', 'notifications', 'data'].forEach((id) => {
      expect(screen.getByText(i18n.t(`settings.nav.${id}`))).toBeInTheDocument()
    })
    expect(screen.getByText('亚太服')).toBeInTheDocument()
    expect(screen.getByText('已连接')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /云同步/ })).toHaveAttribute('aria-current', 'page')
    expect(screen.getByRole('button', { name: /通用/ })).not.toHaveAttribute('aria-current')
  })

  it('calls onTabChange when an item is clicked', () => {
    render(
      <SettingsNav
        activeTab="general"
        onTabChange={mockOnTabChange}
        pageContext={pageContext}
        availabilityContext={availabilityContext}
      />,
    )
    fireEvent.click(screen.getByText('服务器设置'))
    expect(mockOnTabChange).toHaveBeenCalledWith('server')
  })

  it('keeps notifications between cloud sync and data management', () => {
    render(
      <SettingsNav
        activeTab="general"
        onTabChange={mockOnTabChange}
        pageContext={{
          ...pageContext,
          notificationProps: configuredAvailabilityContext.notificationProps,
        }}
        availabilityContext={configuredAvailabilityContext}
      />,
    )

    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      '通用',
      '服务器设置亚太服',
      '云同步已连接',
      '通知已启用',
      '数据管理',
    ])
  })

  it('hides notifications when the feature is unavailable', () => {
    render(
      <SettingsNav
        activeTab="general"
        onTabChange={mockOnTabChange}
        pageContext={pageContext}
        availabilityContext={availabilityContext}
      />,
    )
    expect(screen.queryByText('通知')).not.toBeInTheDocument()
  })

  it('renders the mobile entry without marking a destination current', () => {
    render(
      <SettingsNav
        activeTab={null}
        onTabChange={mockOnTabChange}
        pageContext={pageContext}
        availabilityContext={availabilityContext}
        showDisclosure
      />,
    )

    expect(screen.getByRole('navigation')).toBeInTheDocument()
    screen
      .getAllByRole('button')
      .forEach((button) => expect(button).not.toHaveAttribute('aria-current'))
    expect(screen.getAllByRole('button')).toHaveLength(4)
    expect(screen.getByRole('button', { name: /通用/ })).toHaveAttribute(
      'data-settings-initial-focus',
      'true',
    )
  })

  it('keeps the same page order in the mobile entry when notifications are available', () => {
    render(
      <SettingsNav
        activeTab={null}
        onTabChange={mockOnTabChange}
        pageContext={{
          ...pageContext,
          notificationProps: configuredAvailabilityContext.notificationProps,
        }}
        availabilityContext={configuredAvailabilityContext}
        showDisclosure
      />,
    )

    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
      '通用',
      '服务器设置亚太服',
      '云同步已连接',
      '通知已启用',
      '数据管理',
    ])
  })
})
