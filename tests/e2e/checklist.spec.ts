import { expect, test } from '@playwright/test'

test('persists a completed checklist item after reloading the page', async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const taskName = 'E2E persistence task'
  await page.getByRole('button', { name: 'Add task' }).click()
  await page.getByPlaceholder('Enter a task name...').fill(taskName)
  await page.getByRole('button', { name: 'Add', exact: true }).click()

  await page.getByRole('button', { name: `Mark “${taskName}” as complete` }).click()
  await expect(
    page.getByRole('button', { name: `Mark “${taskName}” as incomplete` }),
  ).toHaveAttribute('aria-pressed', 'true')

  await page.reload()

  await expect(page.getByText(taskName, { exact: true })).toBeVisible()
  await expect(
    page.getByRole('button', { name: `Mark “${taskName}” as incomplete` }),
  ).toHaveAttribute('aria-pressed', 'true')
})

test('reorders tasks by dragging their handles and persists the order after reload', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 1400 })
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const firstTask = 'Drag order first task'
  const secondTask = 'Drag order second task'

  for (const taskName of [firstTask, secondTask]) {
    await page.getByRole('button', { name: 'Add task' }).click()
    await page.getByPlaceholder('Enter a task name...').fill(taskName)
    await page.getByRole('button', { name: 'Add', exact: true }).click()
  }

  const getTaskOrder = () =>
    page.evaluate(
      ([firstName, secondName]) => {
        const findTask = (name: string) =>
          Array.from(document.querySelectorAll('*')).find(
            (element) => element.childElementCount === 0 && element.textContent?.trim() === name,
          )
        const first = findTask(firstName)
        const second = findTask(secondName)
        if (!first || !second) return null
        return first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING
          ? [firstName, secondName]
          : [secondName, firstName]
      },
      [firstTask, secondTask] as const,
    )

  await expect.poll(getTaskOrder).toEqual([firstTask, secondTask])

  const dragHandleFor = (taskName: string) =>
    page
      .getByText(taskName, { exact: true })
      .locator('xpath=ancestor::div[.//button[@aria-label="Drag to reorder"]][1]')
      .getByRole('button', { name: 'Drag to reorder' })
  const sourceHandle = dragHandleFor(secondTask)
  const destinationHandle = dragHandleFor(firstTask)
  await expect(sourceHandle).toBeVisible()
  await expect(destinationHandle).toBeVisible()
  await sourceHandle.hover()
  const source = await sourceHandle.boundingBox()
  const destination = await destinationHandle.boundingBox()
  expect(source).not.toBeNull()
  expect(destination).not.toBeNull()

  await page.mouse.down()
  await page.mouse.move(source!.x + source!.width / 2, source!.y + source!.height / 2 + 12, {
    steps: 3,
  })
  await page.mouse.move(destination!.x + destination!.width / 2, destination!.y + 4, {
    steps: 10,
  })
  await page.mouse.up()

  await expect.poll(getTaskOrder).toEqual([secondTask, firstTask])
  await page.reload()
  await expect.poll(getTaskOrder).toEqual([secondTask, firstTask])
})

test('edits and archives a task from compact item actions without horizontal overflow', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 800 })
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const taskName = 'Compact action task'
  const updatedName = 'Updated compact task'
  await page.getByRole('button', { name: 'Add task' }).click()
  await page.getByPlaceholder('Enter a task name...').fill(taskName)
  await page.getByRole('button', { name: 'Add', exact: true }).click()

  await page.getByText(taskName, { exact: true }).click()
  const actionButtons = ['Edit', 'Archive', 'Delete'].map((name) =>
    page.getByRole('button', { name, exact: true }),
  )
  for (const button of actionButtons) {
    await expect(button).toBeVisible()
    const box = await button.boundingBox()
    expect(box).not.toBeNull()
    expect(box!.x).toBeGreaterThanOrEqual(0)
    expect(box!.x + box!.width).toBeLessThanOrEqual(320)
  }

  await actionButtons[0].click()
  await page.getByRole('textbox', { name: 'Edit task name' }).fill(updatedName)
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()

  await page.getByText(updatedName, { exact: true }).click()
  await page.getByRole('button', { name: 'Archive', exact: true }).click()
  await expect(page.getByRole('button', { name: `Mark “${updatedName}” as complete` })).toHaveCount(
    0,
  )
  await expect(page.getByRole('button', { name: 'Archived tasks (1)' })).toBeVisible()
  await expect(page.getByText(updatedName, { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(
    true,
  )
})

test('keeps archived tasks visible when switching between cycles with archived tasks', async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 900 })
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()

  const addAndArchiveTask = async (taskName: string) => {
    await page.getByRole('button', { name: 'Add task' }).click()
    await page.getByPlaceholder('Enter a task name...').fill(taskName)
    await page.getByRole('button', { name: 'Add', exact: true }).click()
    await page.getByText(taskName, { exact: true }).click()
    await page.getByRole('button', { name: 'Archive', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Archived tasks (1)' })).toBeVisible()
    await expect(page.getByText(taskName, { exact: true })).toBeVisible()
  }

  await addAndArchiveTask('Daily archived task')
  await page.getByRole('tab', { name: 'Weekly' }).click()
  await addAndArchiveTask('Weekly archived task')

  await page.getByRole('tab', { name: 'Daily' }).click()
  await page.getByRole('tab', { name: 'Weekly' }).click()

  await expect(page.getByRole('button', { name: 'Archived tasks (1)' })).toBeVisible()
  await expect(page.getByText('Weekly archived task', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unarchive', exact: true })).toBeVisible()

  await page.getByRole('tab', { name: 'Daily' }).click()
  await expect(page.getByRole('button', { name: 'Archived tasks (1)' })).toBeVisible()
  await expect(page.getByText('Daily archived task', { exact: true })).toBeVisible()
})
