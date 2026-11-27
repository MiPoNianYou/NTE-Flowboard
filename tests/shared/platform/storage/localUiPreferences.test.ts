import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_LOCAL_UI_PREFERENCES,
  LOCAL_UI_PREFERENCES_STORAGE_KEY,
  isThemePreference,
  getEffectiveLocale,
  parseLocalUiPreferences,
  readLocalUiPreferences,
  resolveEnvironmentLocale,
  resolveEnvironmentTheme,
  resolveEnvironmentTimeFormat,
  updateLocalUiPreferences,
} from '../../../../src/shared/platform/storage/localUiPreferences'

const LEGACY_THEME_PREFERENCE_STORAGE_KEY = 'flowboard-theme-preference'
const LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY = 'flowboard-hidden-section-open'
const OLDEST_HIDDEN_SECTION_OPEN_STORAGE_KEY = 'nte-hidden-section-open'

beforeEach(() => localStorage.clear())

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('local UI preferences', () => {
  it('accepts only supported explicit theme values', () => {
    expect(isThemePreference('light')).toBe(true)
    expect(isThemePreference('dark')).toBe(true)
    expect(isThemePreference('system')).toBe(false)
  })

  it('maps every Chinese browser locale to simplified Chinese', () => {
    expect(resolveEnvironmentLocale(['zh-TW'])).toBe('zh-CN')
    expect(resolveEnvironmentLocale(['zh-HK', 'en-US'])).toBe('zh-CN')
  })

  it('maps non-Chinese browser locales to English', () => {
    expect(resolveEnvironmentLocale(['ja-JP', 'en-GB'])).toBe('en-US')
    expect(resolveEnvironmentLocale(['en-US', 'zh-CN'])).toBe('en-US')
  })

  it('falls back to Chinese and dark when the environment is unavailable', () => {
    expect(resolveEnvironmentLocale([])).toBe('zh-CN')
    expect(resolveEnvironmentTheme(null)).toBe('dark')
  })

  it('resolves an available system appearance to an explicit theme', () => {
    expect(resolveEnvironmentTheme(false)).toBe('light')
    expect(resolveEnvironmentTheme(true)).toBe('dark')
  })

  it('resolves the environment time format to an explicit preference', () => {
    expect(resolveEnvironmentTimeFormat(true)).toBe('12h')
    expect(resolveEnvironmentTimeFormat(false)).toBe('24h')
    expect(resolveEnvironmentTimeFormat(null)).toBe('24h')
  })

  it('defaults invalid persisted values without losing valid fields', () => {
    expect(
      parseLocalUiPreferences(
        '{"theme":"contrast","language":"fr-FR","timeFormat":"12h"}',
        DEFAULT_LOCAL_UI_PREFERENCES,
      ),
    ).toEqual({
      theme: 'dark',
      language: 'zh-CN',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
    expect(parseLocalUiPreferences('invalid', DEFAULT_LOCAL_UI_PREFERENCES)).toEqual(
      DEFAULT_LOCAL_UI_PREFERENCES,
    )
  })

  it('discards retired system values and uses the supplied defaults', () => {
    expect(
      parseLocalUiPreferences('{"theme":"system","language":"system","timeFormat":"24h"}', {
        theme: 'light',
        language: 'en-US',
        timeFormat: '12h',
        hiddenSectionOpen: false,
      }),
    ).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: false,
    })
  })

  it('persists environment defaults on the first read', () => {
    localStorage.clear()
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    )
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      hour12: true,
    } as Intl.ResolvedDateTimeFormatOptions)

    expect(readLocalUiPreferences()).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
    expect(JSON.parse(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)!)).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
  })

  it('falls back safely when browser environment APIs throw', () => {
    localStorage.clear()
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => {
        throw new Error('unavailable')
      }),
    )
    vi.spyOn(navigator, 'languages', 'get').mockImplementation(() => {
      throw new Error('unavailable')
    })
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(() => {
      throw new Error('unavailable')
    })

    expect(readLocalUiPreferences()).toEqual(DEFAULT_LOCAL_UI_PREFERENCES)
  })

  it('returns parsed preferences when normalization cannot be written', () => {
    const rawPreferences =
      '{ "theme": "light", "language": "en-US", "timeFormat": "12h", "hiddenSectionOpen": false }'
    localStorage.setItem(LOCAL_UI_PREFERENCES_STORAGE_KEY, rawPreferences)
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('storage blocked')
    })

    expect(readLocalUiPreferences()).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: false,
    })
    expect(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)).toBe(rawPreferences)
  })

  it.each(['getItem', 'getter'] as const)(
    'uses environment defaults without overwriting preferences when storage %s throws',
    (failure) => {
      vi.stubGlobal(
        'matchMedia',
        vi.fn(() => ({ matches: false })),
      )
      vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US'])
      vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
        hour12: true,
      } as Intl.ResolvedDateTimeFormatOptions)
      const setItem = vi.spyOn(Storage.prototype, 'setItem')
      const storageAccess =
        failure === 'getter'
          ? vi.spyOn(globalThis, 'localStorage', 'get')
          : vi.spyOn(Storage.prototype, 'getItem')
      storageAccess.mockImplementation(() => {
        throw new Error('storage blocked')
      })

      try {
        expect(readLocalUiPreferences()).toEqual({
          theme: 'light',
          language: 'en-US',
          timeFormat: '12h',
          hiddenSectionOpen: true,
        })
        expect(getEffectiveLocale()).toBe('en-US')
        expect(setItem).not.toHaveBeenCalled()
      } finally {
        storageAccess.mockRestore()
      }
    },
  )

  it('does not query the environment when every saved preference is explicit', () => {
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        theme: 'light',
        language: 'en-US',
        timeFormat: '12h',
        hiddenSectionOpen: false,
      }),
    )
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => {
        throw new Error('should not be called')
      }),
    )
    vi.spyOn(navigator, 'languages', 'get').mockImplementation(() => {
      throw new Error('should not be read')
    })
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(() => {
      throw new Error('should not be called')
    })

    expect(readLocalUiPreferences()).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: false,
    })
  })

  it('normalizes a damaged object without creating a corrupted backup', () => {
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: true })),
    )
    vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['zh-CN'])
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      hour12: false,
    } as Intl.ResolvedDateTimeFormatOptions)
    localStorage.setItem(LOCAL_UI_PREFERENCES_STORAGE_KEY, '{broken')

    expect(readLocalUiPreferences()).toEqual(DEFAULT_LOCAL_UI_PREFERENCES)
    expect(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)).toBe(
      JSON.stringify(DEFAULT_LOCAL_UI_PREFERENCES),
    )
    expect(localStorage.getItem('flowboard-display-preferences-corrupted-backup')).toBeNull()
  })

  it('does not read or remove a retired corrupted backup while loading current preferences', () => {
    localStorage.setItem('flowboard-display-preferences-corrupted-backup', '{broken')
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify(DEFAULT_LOCAL_UI_PREFERENCES),
    )
    const getItem = vi.spyOn(Storage.prototype, 'getItem')

    expect(readLocalUiPreferences()).toEqual(DEFAULT_LOCAL_UI_PREFERENCES)
    expect(getItem).not.toHaveBeenCalledWith('flowboard-display-preferences-corrupted-backup')
    expect(localStorage.getItem('flowboard-display-preferences-corrupted-backup')).toBe('{broken')
  })

  it('uses the environment theme instead of a legacy theme when the current theme is missing', () => {
    localStorage.clear()
    vi.stubGlobal(
      'matchMedia',
      vi.fn(() => ({ matches: false })),
    )
    localStorage.setItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY, 'dark')
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ language: 'en-US', timeFormat: '12h' }),
    )

    expect(readLocalUiPreferences()).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
    expect(localStorage.getItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY)).toBe('dark')
    expect(JSON.parse(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)!)).toEqual({
      theme: 'light',
      language: 'en-US',
      timeFormat: '12h',
      hiddenSectionOpen: true,
    })
  })

  it('updates one preference without overwriting the others', () => {
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ theme: 'dark', language: 'zh-CN', timeFormat: '24h' }),
    )

    expect(updateLocalUiPreferences({ language: 'en-US' })).toEqual({
      theme: 'dark',
      language: 'en-US',
      timeFormat: '24h',
      hiddenSectionOpen: true,
    })
  })

  it('uses the default hidden-section value instead of either legacy key', () => {
    localStorage.clear()
    localStorage.setItem(LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY, 'false')
    localStorage.setItem(OLDEST_HIDDEN_SECTION_OPEN_STORAGE_KEY, 'true')

    expect(readLocalUiPreferences().hiddenSectionOpen).toBe(true)
    expect(localStorage.getItem(LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY)).toBe('false')
    expect(localStorage.getItem(OLDEST_HIDDEN_SECTION_OPEN_STORAGE_KEY)).toBe('true')
    expect(JSON.parse(localStorage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)!)).toMatchObject({
      hiddenSectionOpen: true,
    })
  })

  it('keeps the current hidden-section preference without reading the legacy key', () => {
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        theme: 'dark',
        language: 'zh-CN',
        timeFormat: '24h',
        hiddenSectionOpen: true,
      }),
    )
    localStorage.setItem(LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY, 'false')
    const getItem = vi.spyOn(Storage.prototype, 'getItem')

    expect(readLocalUiPreferences().hiddenSectionOpen).toBe(true)
    expect(getItem).not.toHaveBeenCalledWith(LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY)
    expect(localStorage.getItem(LEGACY_HIDDEN_SECTION_OPEN_STORAGE_KEY)).toBe('false')
  })

  it('keeps a conflicting legacy theme while current preferences win', () => {
    localStorage.setItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY, 'light')
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ theme: 'dark', language: 'zh-CN', timeFormat: '24h' }),
    )
    expect(readLocalUiPreferences().theme).toBe('dark')
    expect(localStorage.getItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY)).toBe('light')
  })

  it('does not remove an invalid legacy theme while loading current preferences', () => {
    localStorage.setItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY, 'system')
    readLocalUiPreferences()
    expect(localStorage.getItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY)).toBe('system')
  })

  it('updates current preferences without reading or deleting a legacy theme', () => {
    localStorage.setItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY, 'light')
    localStorage.setItem(
      LOCAL_UI_PREFERENCES_STORAGE_KEY,
      JSON.stringify({ theme: 'dark', language: 'zh-CN', timeFormat: '24h' }),
    )
    const getItem = vi.spyOn(Storage.prototype, 'getItem')
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem')

    expect(updateLocalUiPreferences({ language: 'en-US' })).toMatchObject({
      theme: 'dark',
      language: 'en-US',
    })

    expect(getItem).not.toHaveBeenCalledWith(LEGACY_THEME_PREFERENCE_STORAGE_KEY)
    expect(removeItem).not.toHaveBeenCalled()
    expect(localStorage.getItem(LEGACY_THEME_PREFERENCE_STORAGE_KEY)).toBe('light')
  })
})
