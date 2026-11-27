import { readFile } from 'node:fs/promises'
import { expect, test } from '@playwright/test'

test('exports current data, rejects a legacy backup, and imports a current backup', async ({
  page,
}) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const preservedTask = 'Preserved E2E task'
  await page.getByRole('button', { name: 'Add task' }).click()
  await page.getByPlaceholder('Enter a task name...').fill(preservedTask)
  await page.getByRole('button', { name: 'Add', exact: true }).click()

  await page.getByRole('button', { name: /^(?:打开设置|Open settings)$/ }).click()
  const dialog = page.locator('[role="dialog"]:visible')
  await dialog.getByRole('button', { name: /^(?:数据管理|Data)$/ }).click()

  const downloadPromise = page.waitForEvent('download')
  await dialog.getByRole('button', { name: /^(?:导出数据|Export data)/ }).click()
  const download = await downloadPromise
  expect(download.suggestedFilename()).toBe('NTE_Flowboard.json')

  const downloadPath = await download.path()
  expect(downloadPath).not.toBeNull()
  const exportedData = JSON.parse(await readFile(downloadPath!, 'utf8')) as Record<string, unknown>
  expect(exportedData).toMatchObject({
    daily: expect.any(Array),
    weekly: expect.any(Array),
    monthly: expect.any(Array),
    settings: expect.any(Object),
  })

  const importedTask = 'Imported E2E task'
  const backup = {
    ...exportedData,
    daily: [
      {
        id: 'imported-e2e-task',
        text: importedTask,
        isCompleted: false,
        isHidden: false,
        order: 1,
        tags: ['Backup'],
      },
    ],
    weekly: [],
    monthly: [],
  }
  const { id: _id, ...legacyItem } = backup.daily[0]
  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'legacy-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...backup, daily: [legacyItem] })),
  })

  await expect(dialog.getByText(/^(?:文件错误|Invalid file)$/)).toBeVisible()
  await expect(page.getByText(importedTask, { exact: true })).toHaveCount(0)
  await expect(page.getByText(preservedTask, { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByText(preservedTask, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^(?:打开设置|Open settings)$/ }).click()
  await dialog.getByRole('button', { name: /^(?:数据管理|Data)$/ }).click()

  await dialog.locator('input[type="file"]').setInputFiles({
    name: 'flowboard-backup.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(backup)),
  })

  await expect(dialog.getByText(/^(?:导入完成|Import complete)$/)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(page.getByText(importedTask, { exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByText(importedTask, { exact: true })).toBeVisible()
})
