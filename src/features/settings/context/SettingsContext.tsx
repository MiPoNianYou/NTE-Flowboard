import { createContext, useContext } from 'react'
import type { ChecklistSettings, ChecklistUiPreferences } from '../../../shared/data/checklistData'

export interface SettingsContextValue {
  settings: ChecklistSettings
  updateSettings: (partial: Partial<ChecklistSettings>) => void
  uiPreferences: ChecklistUiPreferences
  updateUiPreferences: (partial: Partial<ChecklistUiPreferences>) => void
}

export const SettingsContext = createContext<SettingsContextValue | null>(null)

export function useSettings(): SettingsContextValue {
  const context = useContext(SettingsContext)
  if (!context) {
    throw new Error('useSettings must be used within a SettingsContext.Provider')
  }
  return context
}
