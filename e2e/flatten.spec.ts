import { expect, test } from '@playwright/test'
import { PDFDocument } from 'pdf-lib'
import { makePdf } from '../tests/helpers/makePdf'
import { downloadWithName, dragOnPage, openPdfInApp, pixelAt, storedAnnotations } from './helpers'

test('the checkbox starts unticked and a normal download is unchanged', async ({ page }) => {
  await openPdfInApp(page, await makePdf([{ width: 612, height: 792 }]))
  await page.getByTestId('tool-rectangle').click()
  await dragOnPage(page, [60, 200], [260, 260])
  await expect(page.getByTestId('flatten-checkbox')).not.toBeChecked()
  const { bytes, filename } = await downloadWithName(page)
  expect(filename).toBe('sample-annotated.pdf')
  const doc = await PDFDocument.load(bytes)
  expect(doc.getPage(0).node.Annots()?.size()).toBe(1)
})

for (const rotate of [0, 90] as const) {
  test(`a flattened download bakes the edits in on a page rotated ${rotate}`, async ({ page }) => {
    await openPdfInApp(page, await makePdf([{ width: 612, height: 792, rotate }]))
    await page.getByTestId('tool-rectangle').click()
    await page.getByTestId('fill-swatch-1e88e5').click()
    await dragOnPage(page, [60, 200], [260, 260])
    await page.getByTestId('flatten-checkbox').check()
    const { bytes, filename } = await downloadWithName(page)
    expect(filename).toBe('sample-flattened.pdf')

    const again = await page.context().newPage()
    await openPdfInApp(again, bytes, filename)
    await expect(again.getByTestId('annotation-rectangle')).toHaveCount(0)
    expect(await storedAnnotations(again)).toHaveLength(0)
    // the fill is painted by the page itself, where it was drawn
    // (polled: the canvas can be sized before it has finished painting)
    await expect.poll(async () => (await pixelAt(again, 0, 160, 230)).slice(0, 3)).not.toEqual([255, 255, 255])
  })
}
