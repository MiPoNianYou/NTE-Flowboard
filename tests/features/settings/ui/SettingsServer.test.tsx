import type { ReactNode } from 'react'
import { render as renderBase, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { SettingsServer } from '../../../../src/features/settings/ui/SettingsServer'
import { LocalUiPreferencesProvider } from '../../../../src/shared/context/LocalUiPreferencesContext'
import { LOCAL_UI_PREFERENCES_STORAGE_KEY } from '../../../../src/shared/platform/storage/localUiPreferences'

function render(ui: ReactNode) {
  return renderBase(<LocalUiPreferencesProvider>{ui}</LocalUiPreferencesProvider>)
}

const mockUpdateSettings = vi.fn()
let mockServerRegion = 'asia'

vi.mock('../../../../src/features/settings/context/SettingsContext', () => ({
  useSettings: () => ({
    settings: {
      serverRegion: mockServerRegion,
      isAutoMoveEnabled: true,
      shouldConfirmDelete: true,
    },
    updateSettings: mockUpdateSettings,
  }),
}))

describe('SettingsServer', () => {
  it('should render all regions and expose the current selection', () => {
    mockServerRegion = 'america'
    render(<SettingsServer />)

    expect(screen.getByRole('button', { name: /亚太服/ })).toHaveAttribute('aria-pressed', 'false')
    expect(screen.getByRole('button', { name: /美服/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /欧服/ })).toBeInTheDocument()
    mockServerRegion = 'asia'
  })

  it('should call updateSettings when region clicked', () => {
    mockUpdateSettings.mockClear()
    render(<SettingsServer />)
    fireEvent.click(screen.getByText('欧服').closest('button')!)
    expect(mockUpdateSettings).toHaveBeenCalledWith({ serverRegion: 'europe' })
  })

  it('should render reset time info', () => {
    render(<SettingsServer />)
    expect(screen.getByText(/每日 · 每周一 · 每月一日/)).toBeInTheDocument()
    expect(screen.getByText(/5:00/)).toBeInTheDocument()
    expect(screen.getByText(/重置/)).toBeInTheDocument()
  })

  it('uses the compact English schedule with a 12-hour reset time', async () => {
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ language: 'en-US', timeFormat: '12h' }),
    )

    render(<SettingsServer />)

    await waitFor(() =>
      expect(
        screen.getByText('Resets: daily, weekly (Mon), monthly (1st) at 5:00 AM'),
      ).toBeInTheDocument(),
    )
  })

  it('keeps mobile region choices selectable in the compact list', () => {
    mockUpdateSettings.mockClear()
    render(<SettingsServer mobile />)

    expect(screen.getByRole('button', { name: /亚太服/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByText('UTC+8 (固定)')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /美服/ }))

    expect(mockUpdateSettings).toHaveBeenCalledWith({ serverRegion: 'america' })
  })
})
