import { createRef, type ReactNode } from 'react'
import { fireEvent, render as renderBase, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { SettingsLayout } from '../../../../src/features/settings/ui/SettingsLayout'
import type { CloudSyncViewState } from '../../../../src/features/cloud-synchronization/cloudSyncContracts'
import { LocalUiPreferencesProvider } from '../../../../src/shared/context/LocalUiPreferencesContext'
import { ThemeProvider } from '../../../../src/shared/context/ThemeContext'
import type { NotificationSettingsProps } from '../../../../src/features/notifications/notificationContracts'

function render(ui: ReactNode) {
  return renderBase(
    <LocalUiPreferencesProvider>
      <ThemeProvider>{ui}</ThemeProvider>
    </LocalUiPreferencesProvider>,
  )
}

vi.mock('../../../../src/features/settings/context/SettingsContext', () => ({
  useSettings: () => ({
    settings: { serverRegion: 'asia', isAutoMoveEnabled: true, shouldConfirmDelete: true },
    updateSettings: vi.fn(),
    uiPreferences: { cloudPatchHidden: false },
    updateUiPreferences: vi.fn(),
  }),
}))

const configuredCloudSyncProps = {
  syncStatus: 'connected' as const,
  lastSyncTime: null,
  syncError: null,
  isConfigured: true,
  hasPendingLocalChanges: false,
  backgroundSyncStatus: 'ready' as const,
  requiresDatabaseUpgrade: false,
  onSetupSupabase: vi.fn(),
  onTriggerSync: vi.fn(),
  onTeardownSupabase: vi.fn(),
  onClearSyncError: vi.fn(),
}

const enabledNotificationProps = {
  status: 'enabled',
  preferences: { beforeResetEnabled: true, resetEnabled: true, leadHours: 6 },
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
} satisfies NotificationSettingsProps

function renderMobileLayout(
  reduceMotion = false,
  tabLabel = '云同步',
  cloudSyncProps: CloudSyncViewState = configuredCloudSyncProps,
) {
  render(
    <SettingsLayout
      onManualReset={vi.fn()}
      restoreDefaultsControls={{
        onRestoreDefaults: async () => 'success',
        onUndoRestoreDefaults: async () => 'success',
        hasRestoreBackup: false,
        hasChangesSinceRestore: false,
      }}
      onExport={vi.fn()}
      onImportFile={vi.fn()}
      fileInputRef={createRef<HTMLInputElement>()}
      isImportError={false}
      isImportSuccess={false}
      isExportSuccess={false}
      cloudSyncProps={cloudSyncProps}
      renderHeader={({ title, backLabel, onBack }) => (
        <header>
          {onBack && (
            <button type="button" onClick={onBack}>
              {backLabel}
            </button>
          )}
          <div data-testid="mobile-settings-header">{title}</div>
        </header>
      )}
      reduceMotion={reduceMotion}
    />,
  )

  fireEvent.click(screen.getAllByText(tabLabel)[0])
}

describe('mobile focused field scrolling', () => {
  it('selects the default settings page on desktop', () => {
    render(
      <SettingsLayout
        onManualReset={vi.fn()}
        restoreDefaultsControls={{
          onRestoreDefaults: async () => 'success',
          onUndoRestoreDefaults: async () => 'success',
          hasRestoreBackup: false,
          hasChangesSinceRestore: false,
        }}
        onExport={vi.fn()}
        onImportFile={vi.fn()}
        fileInputRef={createRef<HTMLInputElement>()}
        isImportError={false}
        isImportSuccess={false}
        isExportSuccess={false}
        cloudSyncProps={configuredCloudSyncProps}
        reduceMotion
      />,
    )

    expect(screen.getAllByRole('button', { name: '通用' })).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: '通用' })[0]).not.toHaveAttribute('aria-current')
    expect(screen.getAllByRole('button', { name: '通用' })[1]).toHaveAttribute(
      'aria-current',
      'page',
    )
  })

  it('keeps display preferences inline on the general page', () => {
    renderMobileLayout(true, '通用')

    const mobilePage = document.querySelector('[data-settings-mobile-page]')
    expect(mobilePage).not.toBeNull()

    const themeChoices = within(mobilePage as HTMLElement)
      .getByRole('group', { name: '外观' })
      .querySelectorAll('button')
    const languageChoices = within(mobilePage as HTMLElement)
      .getByRole('group', { name: '语言' })
      .querySelectorAll('button')
    const timeChoices = within(mobilePage as HTMLElement)
      .getByRole('group', { name: '时间格式' })
      .querySelectorAll('button')

    expect(themeChoices).toHaveLength(2)
    expect(languageChoices).toHaveLength(2)
    expect(timeChoices).toHaveLength(2)
    expect(within(mobilePage as HTMLElement).queryByText('系统')).not.toBeInTheDocument()

    fireEvent.click(within(mobilePage as HTMLElement).getByRole('button', { name: '浅色' }))
    expect(screen.getByTestId('mobile-settings-header')).toHaveTextContent('通用')
  })

  it('keeps the current header inside the moving page', () => {
    renderMobileLayout()

    expect(screen.getAllByTestId('mobile-settings-header')).toHaveLength(1)
    expect(screen.getByTestId('mobile-settings-header')).toHaveTextContent('云同步')
    expect(
      screen.getByTestId('mobile-settings-header').closest('[data-settings-mobile-page]'),
    ).not.toBeNull()
  })

  it('returns from a mobile subpage to settings navigation', () => {
    renderMobileLayout(true)

    fireEvent.click(screen.getByRole('button', { name: '设置' }))

    expect(screen.getByTestId('mobile-settings-header')).toHaveTextContent('设置')
    expect(
      within(document.querySelector('[data-settings-mobile-page]') as HTMLElement).getByText(
        '通用',
      ),
    ).toBeInTheDocument()
  })

  it('uses a compact notification status in the English sidebar', async () => {
    render(
      <SettingsLayout
        onManualReset={vi.fn()}
        restoreDefaultsControls={{
          onRestoreDefaults: async () => 'success',
          onUndoRestoreDefaults: async () => 'success',
          hasRestoreBackup: false,
          hasChangesSinceRestore: false,
        }}
        onExport={vi.fn()}
        onImportFile={vi.fn()}
        fileInputRef={createRef<HTMLInputElement>()}
        isImportError={false}
        isImportSuccess={false}
        isExportSuccess={false}
        cloudSyncProps={configuredCloudSyncProps}
        notificationProps={enabledNotificationProps}
        reduceMotion
      />,
    )

    fireEvent.click(screen.getAllByRole('button', { name: '英文' })[0])

    await waitFor(() => {
      expect(screen.getAllByText('Enabled').length).toBeGreaterThan(0)
    })
    expect(screen.queryByText('System notifications are enabled')).not.toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Simplified Chinese' })[0])
  })
})
