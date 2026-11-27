import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it } from 'vitest'
import { LocalUiPreferencesProvider } from '../../../src/shared/context/LocalUiPreferencesContext'
import { ThemeProvider, useTheme } from '../../../src/shared/context/ThemeContext'
import { LOCAL_UI_PREFERENCES_STORAGE_KEY } from '../../../src/shared/platform/storage/localUiPreferences'
import { purgeRetiredStorageData } from '../../../src/shared/platform/storage/purgeRetiredStorageData'

function ThemeProbe() {
  const { setThemePreference, themePreference } = useTheme()
  return (
    <>
      <output data-testid="theme">{themePreference}</output>
      <button type="button" onClick={() => setThemePreference('light')}>
        light
      </button>
    </>
  )
}

function renderTheme() {
  return render(
    <LocalUiPreferencesProvider>
      <ThemeProvider>
        <ThemeProbe />
      </ThemeProvider>
    </LocalUiPreferencesProvider>,
  )
}

beforeEach(() => {
  localStorage.clear()
  document.documentElement.dataset.theme = 'dark'
})

describe('ThemeProvider', () => {
  it('updates the document and saved preference after a manual selection', () => {
    renderTheme()

    fireEvent.click(screen.getByRole('button', { name: 'light' }))

    expect(screen.getByTestId('theme')).toHaveTextContent('light')
    expect(document.documentElement.dataset.theme).toBe('light')
    expect(JSON.parse(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)!)).toMatchObject({
      theme: 'light',
    })
  })

  it('accepts an updated preference from another browser tab', async () => {
    renderTheme()

    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        theme: 'light',
        language: 'zh-CN',
        timeFormat: '24h',
        hiddenSectionOpen: true,
      }),
    )
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: LOCAL_UI_PREFERENCES_STORAGE_KEY }))
    })

    expect(screen.getByTestId('theme')).toHaveTextContent('light')
    expect(document.documentElement.dataset.theme).toBe('light')
  })

  it('uses the environment after startup removes the retired theme key', () => {
    localStorage.setItem('flowboard-theme-preference', 'light')
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ language: 'en-US', timeFormat: '12h' }),
    )

    purgeRetiredStorageData()
    renderTheme()

    expect(JSON.parse(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)!)).toEqual({
      theme: 'dark',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
    expect(localStorage.getItem('flowboard-theme-preference')).toBeNull()
  })
})
