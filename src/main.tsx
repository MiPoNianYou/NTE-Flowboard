import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import i18n from './shared/i18n/index'
import './index.css'
import App from './app/App'
import { LocalUiPreferencesProvider } from './shared/context/LocalUiPreferencesContext'
import { ThemeProvider } from './shared/context/ThemeContext'
import { registerAppServiceWorker } from './shared/platform/appServiceWorker'
import { getEffectiveLocale } from './shared/platform/storage/localUiPreferences'
import { purgeRetiredStorageData } from './shared/platform/storage/purgeRetiredStorageData'

purgeRetiredStorageData()
const initialLocale = getEffectiveLocale()
void i18n.changeLanguage(initialLocale)
document.documentElement.lang = initialLocale
document
  .querySelector('meta[name="description"]')
  ?.setAttribute('content', i18n.t('meta.description', { lng: initialLocale }))

void registerAppServiceWorker().catch(() => undefined)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <LocalUiPreferencesProvider>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </LocalUiPreferencesProvider>
  </StrictMode>,
)
