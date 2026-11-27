import { expect, test, type Page } from '@playwright/test'

async function addTask(page: Page, taskName: string) {
  await page.getByRole('button', { name: 'Add task' }).click()
  await page.getByPlaceholder('Enter a task name...').fill(taskName)
  await page.getByRole('button', { name: 'Add', exact: true }).click()
  await expect(page.getByText(taskName, { exact: true })).toBeVisible()
}

function taskRowFor(page: Page, taskName: string) {
  return page.getByTestId('checklist-item-row').filter({
    has: page.getByText(taskName, { exact: true }),
  })
}

function dragHandleFor(page: Page, taskName: string) {
  return taskRowFor(page, taskName).getByRole('button', {
    name: 'Drag to reorder',
    disabled: false,
  })
}

async function getTaskOrder(page: Page, firstTask: string, secondTask: string) {
  const taskRows = await page.getByTestId('checklist-item-row').allTextContents()
  const firstIndex = taskRows.findIndex((text) => text.includes(firstTask))
  const secondIndex = taskRows.findIndex((text) => text.includes(secondTask))
  if (firstIndex < 0 || secondIndex < 0) return null
  return firstIndex < secondIndex ? [firstTask, secondTask] : [secondTask, firstTask]
}

test.beforeEach(async ({ page }) => {
  await page.goto('/')
  await page.evaluate(() => localStorage.clear())
  await page.reload()
})

test('reorders tasks with the keyboard and announces the interaction', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })

  const firstTask = 'Keyboard order first task'
  const secondTask = 'Keyboard order second task'
  await addTask(page, firstTask)
  await addTask(page, secondTask)

  const handle = dragHandleFor(page, secondTask)
  await handle.focus()
  await expect(handle).toHaveAccessibleDescription(/Press Enter or Space to pick up a task/)

  const liveRegion = page.locator('[aria-live="assertive"]')
  await page.keyboard.press('Space')
  await expect(liveRegion).toContainText(`Picked up task “${secondTask}”`)
  await page.keyboard.press('ArrowUp')
  await expect(liveRegion).toContainText(`Moved task “${secondTask}”`)
  await page.keyboard.press('Space')

  await expect
    .poll(() => getTaskOrder(page, firstTask, secondTask))
    .toEqual([secondTask, firstTask])
  await expect(liveRegion).toContainText(`Dropped task “${secondTask}”`)

  await dragHandleFor(page, secondTask).focus()
  await page.keyboard.press('Space')
  await expect(liveRegion).toHaveText(`Picked up task “${secondTask}”. Position 9 of 10.`)
  await page.keyboard.press('Escape')
  await expect(liveRegion).toContainText(`Canceled moving task “${secondTask}”`)
  await expect
    .poll(() => getTaskOrder(page, firstTask, secondTask))
    .toEqual([secondTask, firstTask])
})

test('supports immediately repeating a keyboard reorder without changing the drop target', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 })

  const firstTask = 'Immediate reorder first task'
  const secondTask = 'Immediate reorder second task'
  await addTask(page, firstTask)
  await addTask(page, secondTask)

  const liveRegion = page.locator('[aria-live="assertive"]')
  await dragHandleFor(page, secondTask).focus()
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowUp')
  await page.keyboard.press('Space')
  await dragHandleFor(page, secondTask).focus()
  await page.keyboard.press('Space')

  await expect(liveRegion).toHaveText(`Picked up task “${secondTask}”. Position 9 of 10.`)

  await page.keyboard.press('Space')
  await expect(liveRegion).toContainText(`Dropped task “${secondTask}”`)
  await expect
    .poll(() => getTaskOrder(page, firstTask, secondTask))
    .toEqual([secondTask, firstTask])
})

test('cancels Space and Enter drags when Escape immediately follows activation', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  await addTask(page, 'Immediate Escape base task')

  const liveRegion = page.locator('[aria-live="assertive"]')
  const rows = page.getByTestId('checklist-item-row')
  const activations = [
    { code: 'Space', key: ' ' },
    { code: 'Enter', key: 'Enter' },
  ] as const

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const activation = activations[attempt % activations.length]
    const taskName = `Immediate ${activation.code} Escape task ${attempt}`
    await addTask(page, taskName)
    const previousOrder = await rows.allTextContents()
    const handle = dragHandleFor(page, taskName)
    await handle.focus()
    await handle.evaluate((element, activationKey) => {
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          code: activationKey.code,
          key: activationKey.key,
        }),
      )
      element.dispatchEvent(
        new KeyboardEvent('keydown', {
          bubbles: true,
          cancelable: true,
          code: 'Escape',
          key: 'Escape',
        }),
      )
    }, activation)

    await expect(liveRegion).toContainText(`Canceled moving task “${taskName}”`)
    await expect.poll(() => rows.allTextContents()).toEqual(previousOrder)
  }
})

test('keeps desktop row actions visible while keyboard focus is inside them', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const taskName = 'Keyboard focus action task'
  await addTask(page, taskName)

  const row = taskRowFor(page, taskName)
  const editButton = row.getByRole('button', { name: 'Edit', exact: true })
  const actions = row.getByTestId('checklist-item-actions')

  await editButton.focus()
  await page.mouse.move(0, 0)

  await expect(editButton).toBeFocused()
  await expect
    .poll(() => actions.evaluate((element) => getComputedStyle(element).opacity))
    .toBe('1')
})

test('keeps the desktop settings dialog size stable and its content scrollable', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.getByRole('button', { name: 'Open settings' }).click()
  const dialog = page.locator('[role="dialog"]:visible')
  await expect(dialog).toBeVisible()

  await expect
    .poll(async () => {
      const bounds = await dialog.boundingBox()
      return bounds ? { width: Math.round(bounds.width), height: Math.round(bounds.height) } : null
    })
    .toEqual({ width: 680, height: 640 })
  await expect(dialog).toHaveCSS('height', '640px')

  await dialog.getByRole('button', { name: 'Data', exact: true }).click()
  const content = dialog.locator('.overscroll-contain:visible')
  await expect(content).toHaveCSS('overflow-y', 'auto')

  await dialog.getByRole('button', { name: /^Server/ }).click()
  await expect
    .poll(async () => {
      const bounds = await dialog.boundingBox()
      return bounds ? { width: Math.round(bounds.width), height: Math.round(bounds.height) } : null
    })
    .toEqual({ width: 680, height: 640 })

  await page.setViewportSize({ width: 768, height: 600 })
  const constrainedBounds = await dialog.boundingBox()
  expect(constrainedBounds).not.toBeNull()
  expect(constrainedBounds!.width).toBe(680)
  expect(constrainedBounds!.height).toBe(568)
  expect(constrainedBounds!.x).toBe(44)
  expect(constrainedBounds!.y).toBeGreaterThanOrEqual(16)
  expect(constrainedBounds!.x + constrainedBounds!.width).toBeLessThanOrEqual(752)
  expect(constrainedBounds!.y + constrainedBounds!.height).toBeLessThanOrEqual(584)
})

test('reduces CSS transitions when the system requests reduced motion', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.reload()
  await page.setViewportSize({ width: 1440, height: 1000 })

  const taskName = 'Reduced motion check task'
  await addTask(page, taskName)
  const row = taskRowFor(page, taskName)
  const actions = row.getByTestId('checklist-item-actions')
  const durations = await actions.evaluate((element) =>
    getComputedStyle(element)
      .transitionDuration.split(',')
      .map((duration) => Number.parseFloat(duration)),
  )

  expect(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(
    true,
  )
  expect(durations.every((duration) => duration <= 0.00001)).toBe(true)
})

test('keeps drag and completion controls at 24px on desktop and mobile', async ({ page }) => {
  for (const [width, taskName] of [
    [1440, 'Desktop hit size task'],
    [390, 'Mobile hit size task'],
  ] as const) {
    await page.setViewportSize({ width, height: 1000 })
    await addTask(page, taskName)

    const row = taskRowFor(page, taskName)
    const dragHandle = row.getByRole('button', { name: 'Drag to reorder', disabled: false })
    const completionToggle = row.getByRole('button', {
      name: `Mark “${taskName}” as complete`,
      pressed: false,
    })
    const [dragBounds, completionBounds] = await Promise.all([
      dragHandle.boundingBox(),
      completionToggle.boundingBox(),
    ])

    expect(dragBounds).not.toBeNull()
    expect(completionBounds).not.toBeNull()
    expect(dragBounds).toMatchObject({ width: 24, height: 24 })
    expect(completionBounds).toMatchObject({ width: 24, height: 24 })
  }
})

test('reveals the focused submit button while the add form is expanding', async ({ page }) => {
  const opener = page.getByRole('button', { name: 'Add task' })
  await opener.focus()
  await page.keyboard.press('Enter')
  const input = page.getByPlaceholder('Enter a task name...')
  await expect(input).toBeFocused()
  await input.fill('Task added with the keyboard')

  const card = input.locator('xpath=ancestor::form/../..')
  await card.evaluate((element) => element.setAttribute('data-pinned-add-form', ''))
  await page.addStyleTag({ content: '[data-pinned-add-form] { height: 72px !important; }' })
  await expect(card).toHaveCSS('height', '72px')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')

  const submit = page.getByRole('button', { name: 'Add', exact: true })
  await expect(submit).toBeFocused()
  const [submitBounds, cardBounds] = await Promise.all([submit.boundingBox(), card.boundingBox()])
  if (!submitBounds || !cardBounds) throw new Error('Missing add form bounds')
  expect(submitBounds.y).toBeGreaterThanOrEqual(cardBounds.y)
  expect(submitBounds.y + submitBounds.height).toBeLessThanOrEqual(cardBounds.y + cardBounds.height)

  await page.keyboard.press('Enter')
  await expect(page.getByText('Task added with the keyboard', { exact: true })).toBeVisible()
})

test('uses a readable solid accent for dark primary controls', async ({ page }) => {
  await page.evaluate(() => {
    document.documentElement.dataset.theme = 'dark'
  })

  await page.getByRole('button', { name: 'Add task' }).click()
  const addButton = page.getByRole('button', { name: 'Add', exact: true })
  await expect(addButton).toHaveCSS('background-color', 'rgb(112, 96, 208)')

  const contrast = await addButton.evaluate((element) => {
    const parseRgb = (value: string) => value.match(/[\d.]+/g)!.map(Number)
    const relativeLuminance = (value: string) => {
      const [red, green, blue] = parseRgb(value).map((channel) => {
        const normalized = channel / 255
        return normalized <= 0.03928 ? normalized / 12.92 : ((normalized + 0.055) / 1.055) ** 2.4
      })
      return 0.2126 * red + 0.7152 * green + 0.0722 * blue
    }

    const background = relativeLuminance(getComputedStyle(element).backgroundColor)
    const foreground = relativeLuminance(getComputedStyle(element).color)
    return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05)
  })

  expect(contrast).toBeGreaterThanOrEqual(4.5)
})
