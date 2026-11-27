import { expect, test } from '@playwright/test'
import { createDefaultChecklistData } from '../../src/features/checklist/model/defaultData'
import {
  captureChecklistContent,
  createRestoreSession,
} from '../../src/features/checklist/persistence/checklistRestoreBackup'
import type { ChecklistRevision } from '../../src/features/checklist/persistence/storage'
import {
  CHECKLIST_STORAGE_KEY,
  LOCAL_UI_PREFERENCES_STORAGE_KEY,
  RESTORE_BACKUP_STORAGE_KEY,
} from '../../src/shared/platform/storage/storageKeys'

const displayPreferences = {
  theme: 'dark',
  language: 'en-US',
  timeFormat: '24h',
  hiddenSectionOpen: true,
}

function createCurrentChecklist() {
  const data = createDefaultChecklistData('en-US')
  const timestamp = new Date().toISOString()
  return {
    ...data,
    daily: [
      {
        id: 'current-task',
        text: 'Current task to preserve',
        isCompleted: false,
        isHidden: false,
        order: 1,
        tags: [],
      },
    ],
    weekly: [],
    monthly: [],
    lastDailyReset: timestamp,
    lastWeeklyReset: timestamp,
    lastMonthlyReset: timestamp,
  }
}

test('preserves the current checklist and restore session while deleting retired keys', async ({
  page,
}) => {
  const data = createCurrentChecklist()
  const currentRaw = JSON.stringify({ data, revision: '5:current' })
  const restoreRaw = JSON.stringify(
    createRestoreSession(
      data,
      captureChecklistContent(data),
      new Date(),
      '5:current' as ChecklistRevision,
    ),
  )
  await page.addInitScript(
    ({ checklistKey, preferencesKey, restoreKey, currentRaw, restoreRaw, displayPreferences }) => {
      localStorage.setItem(checklistKey, currentRaw)
      localStorage.setItem(restoreKey, restoreRaw)
      localStorage.setItem(preferencesKey, JSON.stringify(displayPreferences))
      localStorage.setItem('nte-checklist-data', '{"daily":[{"text":"Retired task"}]}')
      localStorage.setItem('flowboard-theme-preference', 'light')
    },
    {
      checklistKey: CHECKLIST_STORAGE_KEY,
      preferencesKey: LOCAL_UI_PREFERENCES_STORAGE_KEY,
      restoreKey: RESTORE_BACKUP_STORAGE_KEY,
      currentRaw,
      restoreRaw,
      displayPreferences,
    },
  )

  await page.goto('/')

  await expect(page.getByText('Current task to preserve', { exact: true })).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en-US')
  const stored = await page.evaluate(
    ({ checklistKey, restoreKey }) => ({
      checklist: localStorage.getItem(checklistKey),
      restore: localStorage.getItem(restoreKey),
      retiredChecklist: localStorage.getItem('nte-checklist-data'),
      retiredTheme: localStorage.getItem('flowboard-theme-preference'),
    }),
    { checklistKey: CHECKLIST_STORAGE_KEY, restoreKey: RESTORE_BACKUP_STORAGE_KEY },
  )
  expect(stored).toEqual({
    checklist: currentRaw,
    restore: restoreRaw,
    retiredChecklist: null,
    retiredTheme: null,
  })
})

test('deletes a bare old checklist and starts with defaults without creating a backup', async ({
  page,
}) => {
  await page.addInitScript(
    ({ checklistKey, preferencesKey, data, displayPreferences }) => {
      localStorage.setItem(checklistKey, JSON.stringify(data))
      localStorage.setItem(preferencesKey, JSON.stringify(displayPreferences))
    },
    {
      checklistKey: CHECKLIST_STORAGE_KEY,
      preferencesKey: LOCAL_UI_PREFERENCES_STORAGE_KEY,
      data: createCurrentChecklist(),
      displayPreferences,
    },
  )

  await page.goto('/')

  await expect(page.getByRole('button', { name: 'Add task' })).toBeVisible()
  await expect(page.getByText('Current task to preserve', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Collect earnings from The Cafe by Origen')).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('flowboard-corrupted-backup'))).toBeNull()
})

test('shows a cleanup warning, continues startup, and retries deletion after reloading', async ({
  page,
}) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await page.addInitScript(
    ({ preferencesKey, displayPreferences }) => {
      localStorage.setItem(preferencesKey, JSON.stringify(displayPreferences))
      if (sessionStorage.getItem('flowboard-e2e-cleanup-attempted')) return
      sessionStorage.setItem('flowboard-e2e-cleanup-attempted', 'true')
      localStorage.setItem('nte-checklist-data', '{"daily":[]}')
      const removeItem = Storage.prototype.removeItem
      Storage.prototype.removeItem = function (key: string) {
        if (key === 'nte-checklist-data') throw new Error('Deletion blocked for this page load')
        removeItem.call(this, key)
      }
    },
    { preferencesKey: LOCAL_UI_PREFERENCES_STORAGE_KEY, displayPreferences },
  )

  await page.goto('/')

  await expect(page.getByRole('button', { name: 'Add task' })).toBeVisible()
  await expect(page.getByText('Cleanup of older data is incomplete', { exact: true })).toBeVisible()
  await expect(
    page.getByText('Older data could not be cleaned up. The app will retry on the next launch.', {
      exact: true,
    }),
  ).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('nte-checklist-data'))).not.toBeNull()

  await page.reload()

  await expect(page.getByRole('button', { name: 'Add task' })).toBeVisible()
  expect(await page.evaluate(() => localStorage.getItem('nte-checklist-data'))).toBeNull()
  await expect(page.getByText('Cleanup of older data is incomplete', { exact: true })).toHaveCount(
    0,
  )
  expect(pageErrors).toEqual([])
})

for (const blockedAccess of ['methods', 'getter'] as const) {
  test(`starts with defaults and a cleanup warning when storage ${blockedAccess} is blocked`, async ({
    page,
  }) => {
    const pageErrors: string[] = []
    page.on('pageerror', (error) => pageErrors.push(error.message))
    await page.addInitScript((blockedAccess) => {
      if (blockedAccess === 'getter') {
        Object.defineProperty(window, 'localStorage', {
          get: () => {
            throw new DOMException('Storage access denied', 'SecurityError')
          },
        })
      } else {
        const denyStorageAccess = () => {
          throw new DOMException('Storage access denied', 'SecurityError')
        }
        Storage.prototype.getItem = denyStorageAccess
        Storage.prototype.setItem = denyStorageAccess
        Storage.prototype.removeItem = denyStorageAccess
      }
    }, blockedAccess)

    await page.goto('/')

    await expect(page.getByRole('button', { name: 'Add task' })).toBeVisible()
    await expect(
      page.getByText('Cleanup of older data is incomplete', { exact: true }),
    ).toBeVisible()
    expect(pageErrors).toEqual([])
  })
}
