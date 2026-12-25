import { expect, test } from '@playwright/test'
import { makePdf } from '../tests/helpers/makePdf'
import { dragOnPage, openPdfInApp } from './helpers'

test('draws, moves and undoes a redaction box', async ({ page }) => {
  await openPdfInApp(page, await makePdf([{ width: 612, height: 792 }]))
  const box = page.getByTestId('annotation-redact')
  await page.getByTestId('tool-redact').click()
  await dragOnPage(page, [100, 200], [300, 260])
  await expect(box).toHaveCount(1)

  await page.getByTestId('tool-select').click()
  const before = (await box.boundingBox())!
  await dragOnPage(page, [200, 230], [250, 280])
  const after = (await box.boundingBox())!
  expect(after.x - before.x).toBeCloseTo(50, 0)
  expect(after.y - before.y).toBeCloseTo(50, 0)

  await page.keyboard.press('ControlOrMeta+z')
  await page.keyboard.press('ControlOrMeta+z')
  await expect(box).toHaveCount(0)
})
