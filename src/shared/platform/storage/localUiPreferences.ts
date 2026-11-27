import { LOCAL_UI_PREFERENCES_STORAGE_KEY } from './storageKeys'
import { isRetiredDisplayPreferences } from './retiredStorageData'
import type { SupportedLocale } from '../../i18n/resources'

export type LanguagePreference = SupportedLocale
export type TimeFormat = '24h' | '12h'
export type ThemePreference = 'light' | 'dark'

export interface DeviceLocalDisplayPreferences {
  theme: ThemePreference
  language: LanguagePreference
  timeFormat: TimeFormat
  hiddenSectionOpen: boolean
}

export { LOCAL_UI_PREFERENCES_STORAGE_KEY } from './storageKeys'

export const DEFAULT_LOCAL_UI_PREFERENCES: DeviceLocalDisplayPreferences = {
  theme: 'dark',
  language: 'zh-CN',
  timeFormat: '24h',
  hiddenSectionOpen: true,
}

export function resolveEnvironmentLocale(
  languages: readonly string[] = getBrowserLanguages(),
): SupportedLocale {
  if (languages.length === 0) return DEFAULT_LOCAL_UI_PREFERENCES.language
  return languages[0].toLowerCase().startsWith('zh') ? 'zh-CN' : 'en-US'
}

export function resolveEnvironmentTheme(
  prefersDark: boolean | null = getPrefersDark(),
): ThemePreference {
  if (prefersDark === null) return DEFAULT_LOCAL_UI_PREFERENCES.theme
  return prefersDark ? 'dark' : 'light'
}

export function resolveEnvironmentTimeFormat(
  hour12: boolean | null = getEnvironmentHour12(),
): TimeFormat {
  if (hour12 === null) return DEFAULT_LOCAL_UI_PREFERENCES.timeFormat
  return hour12 ? '12h' : '24h'
}

function getDefaultLocalUiPreferences(): DeviceLocalDisplayPreferences {
  return {
    theme: resolveEnvironmentTheme(),
    language: resolveEnvironmentLocale(),
    timeFormat: resolveEnvironmentTimeFormat(),
    hiddenSectionOpen: DEFAULT_LOCAL_UI_PREFERENCES.hiddenSectionOpen,
  }
}

function getBrowserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return []
  try {
    if (navigator.languages?.length > 0 && typeof navigator.languages[0] === 'string') {
      return navigator.languages
    }
    return typeof navigator.language === 'string' && navigator.language ? [navigator.language] : []
  } catch {
    return []
  }
}

function getPrefersDark(): boolean | null {
  try {
    if (typeof window === 'undefined' || !window.matchMedia) return null
    const matches = window.matchMedia('(prefers-color-scheme: dark)').matches
    return typeof matches === 'boolean' ? matches : null
  } catch {
    return null
  }
}

function getEnvironmentHour12(): boolean | null {
  try {
    const hour12 = new Intl.DateTimeFormat(undefined, { hour: 'numeric' }).resolvedOptions().hour12
    return typeof hour12 === 'boolean' ? hour12 : null
  } catch {
    return null
  }
}

function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'zh-CN' || value === 'en-US'
}

function isTimeFormat(value: unknown): value is TimeFormat {
  return value === '24h' || value === '12h'
}

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark'
}

interface LocalUiPreferenceFallbacks {
  theme: () => ThemePreference
  language: () => LanguagePreference
  timeFormat: () => TimeFormat
  hiddenSectionOpen: () => boolean
}

function parseStoredLocalUiPreferenceRecord(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !isRetiredDisplayPreferences(value)) {
      return value as Record<string, unknown>
    }
  } catch {
    return null
  }
  return null
}

function parseLocalUiPreferencesWithFallbacks(
  raw: string | null,
  fallbacks: LocalUiPreferenceFallbacks,
): DeviceLocalDisplayPreferences {
  const parsed = raw ? (parseStoredLocalUiPreferenceRecord(raw) ?? {}) : {}

  return {
    theme: isThemePreference(parsed.theme) ? parsed.theme : fallbacks.theme(),
    language: isLanguagePreference(parsed.language) ? parsed.language : fallbacks.language(),
    timeFormat: isTimeFormat(parsed.timeFormat) ? parsed.timeFormat : fallbacks.timeFormat(),
    hiddenSectionOpen:
      typeof parsed.hiddenSectionOpen === 'boolean'
        ? parsed.hiddenSectionOpen
        : fallbacks.hiddenSectionOpen(),
  }
}

export function parseLocalUiPreferences(
  raw: string | null,
  defaults?: DeviceLocalDisplayPreferences,
): DeviceLocalDisplayPreferences {
  let resolvedDefaults = defaults
  const getDefaults = () => {
    resolvedDefaults ??= getDefaultLocalUiPreferences()
    return resolvedDefaults
  }

  return parseLocalUiPreferencesWithFallbacks(raw, {
    theme: () => getDefaults().theme,
    language: () => getDefaults().language,
    timeFormat: () => getDefaults().timeFormat,
    hiddenSectionOpen: () => getDefaults().hiddenSectionOpen,
  })
}

export function readLocalUiPreferences(
  storage: Storage | null = getStorage(),
): DeviceLocalDisplayPreferences {
  if (!storage) return getDefaultLocalUiPreferences()
  let rawPreferences: string | null
  try {
    rawPreferences = storage.getItem(LOCAL_UI_PREFERENCES_STORAGE_KEY)
  } catch {
    return getDefaultLocalUiPreferences()
  }
  const preferences = parseLocalUiPreferences(rawPreferences)
  const serializedPreferences = JSON.stringify(preferences)
  if (rawPreferences !== serializedPreferences) {
    try {
      storage.setItem(LOCAL_UI_PREFERENCES_STORAGE_KEY, serializedPreferences)
    } catch {
      return preferences
    }
  }
  return preferences
}

function saveLocalUiPreferences(
  preferences: DeviceLocalDisplayPreferences,
  storage: Storage | null = getStorage(),
): void {
  if (!storage) return
  storage.setItem(LOCAL_UI_PREFERENCES_STORAGE_KEY, JSON.stringify(preferences))
}

export function updateLocalUiPreferences(
  changes: Partial<DeviceLocalDisplayPreferences>,
  storage: Storage | null = getStorage(),
): DeviceLocalDisplayPreferences {
  const next = { ...readLocalUiPreferences(storage), ...changes }
  saveLocalUiPreferences(next, storage)
  return next
}

export function getEffectiveLocale(): SupportedLocale {
  return readLocalUiPreferences().language
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}
