;(function () {
  var localUiPreferencesKey = 'flowboard-display-preferences'

  function resolveEnvironmentTheme() {
    try {
      if (!window.matchMedia) return 'dark'
      return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    } catch (_error) {
      return 'dark'
    }
  }

  function readTheme() {
    try {
      var rawPreferences = window.localStorage.getItem(localUiPreferencesKey)
      if (rawPreferences) {
        try {
          var preferences = JSON.parse(rawPreferences)
          if (
            preferences &&
            preferences.language !== 'system' &&
            (preferences.theme === 'light' || preferences.theme === 'dark')
          ) {
            return preferences.theme
          }
        } catch (_error) {}
      }

      return resolveEnvironmentTheme()
    } catch (_error) {
      return resolveEnvironmentTheme()
    }
  }

  var theme = readTheme()
  var root = document.documentElement
  root.setAttribute('data-theme', theme)
  root.style.colorScheme = theme

  var themeColor = document.querySelector('meta[name="theme-color"]')
  if (themeColor) themeColor.setAttribute('content', theme === 'dark' ? '#0d0d12' : '#f4f6fb')
})()
