import type { ReactElement, ReactNode } from 'react'
import { render, type RenderOptions } from '@testing-library/react'
import { LocalUiPreferencesProvider } from '../src/context/LocalUiPreferencesContext'
import { ThemeProvider } from '../src/context/ThemeContext'

function TestProviders({ children }: { children: ReactNode }) {
  return (
    <LocalUiPreferencesProvider>
      <ThemeProvider>{children}</ThemeProvider>
    </LocalUiPreferencesProvider>
  )
}

export function renderWithTheme(ui: ReactElement, options?: Omit<RenderOptions, 'wrapper'>) {
  return render(ui, { ...options, wrapper: TestProviders })
}
