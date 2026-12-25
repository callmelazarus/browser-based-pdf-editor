import { expect, test, type Page } from '@playwright/test'
import { PDFDict, PDFDocument, PDFName } from 'pdf-lib'
import { allTextOf } from '../tests/helpers/allText'
import { makePdf } from '../tests/helpers/makePdf'
import {
  canvasWidth, darkBounds, downloadWithName, dragOnPage, openPdfInApp, overlayBox, pixelAt, storedAnnotations, waitForPaint,
} from './helpers'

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

type Box = { x: number; y: number; width: number; height: number }
const isBlack = ([r, g, b]: number[]) => r < 30 && g < 30 && b < 30
const isWhite = ([r, g, b]: number[]) => r > 240 && g > 240 && b > 240
const centre = (b: Box): [number, number] => [b.x + b.width / 2, b.y + b.height / 2]

/** The ink on a page canvas (CSS px from the page's top-left), once it has painted. */
async function inkOn(page: Page, index = 0): Promise<Box> {
  await waitForPaint(page, index)
  const { width, height } = await overlayBox(page, index)
  const ink = await darkBounds(page, index, { x: 0, y: 0, width, height })
  expect(ink).not.toBeNull()
  return ink!
}

/** A redaction box dragged over `b` with a margin. */
async function redactOver(page: Page, b: Box, index = 0, margin = 6) {
  await page.getByTestId('tool-redact').click()
  await dragOnPage(page, [b.x - margin, b.y - margin], [b.x + b.width + margin, b.y + b.height + margin], index)
}

/** Accepts the confirmation dialog and downloads, returning the dialog's message too. */
async function confirmAndDownload(page: Page) {
  let message = ''
  page.once('dialog', (d) => {
    message = d.message()
    void d.accept()
  })
  const result = await downloadWithName(page)
  return { ...result, message }
}

async function reopen(page: Page, bytes: Uint8Array, name = 'redacted.pdf') {
  const again = await page.context().newPage()
  await openPdfInApp(again, bytes, name)
  return again
}

/** Resolves true if a download starts within `ms`. */
function downloadWithin(page: Page, ms: number) {
  return page.waitForEvent('download', { timeout: ms }).then(() => true, () => false)
}

const small = (label: string) => ({ width: 400, height: 300, label })

test('redacts one page and leaves the other', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-ONE and more words'), small('PUBLIC-TWO')]))
  const label = await inkOn(page, 0)
  // Cover only SECRET-ONE: the rest of the line stays visible in the picture.
  const box = { x: 10, y: 10, width: 140, height: 50 }
  expect(label.x + label.width).toBeGreaterThan(box.x + box.width + 40)
  await page.getByTestId('tool-redact').click()
  await dragOnPage(page, [box.x, box.y], [box.x + box.width, box.y + box.height])
  const publicInk = await inkOn(page, 1)

  const { bytes, filename, message } = await confirmAndDownload(page)
  expect(message).toContain('permanently removed')
  expect(filename).toBe('sample-annotated.pdf')
  const text = await allTextOf(bytes)
  expect(text).not.toContain('SECRET-ONE')
  expect(text).toContain('PUBLIC-TWO')

  const again = await reopen(page, bytes)
  await waitForPaint(again, 0)
  expect(isBlack(await pixelAt(again, 0, ...centre(box)))).toBe(true)
  // the picture shows the rest of the line, right of the box
  const right = await darkBounds(again, 0, { x: box.x + box.width + 4, y: box.y, width: 400 - box.x - box.width - 4, height: box.height })
  expect(right).not.toBeNull()
  expect(await inkOn(again, 1)).toEqual(publicInk)
  await expect(again.getByTestId('annotation-redact')).toHaveCount(0)
})

test('dismissing the confirmation downloads nothing', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET')]))
  await redactOver(page, await inkOn(page))
  page.once('dialog', (d) => void d.dismiss())
  const downloaded = downloadWithin(page, 1000)
  await page.getByTestId('download-button').click()
  expect(await downloaded).toBe(false)
  await expect(page.getByTestId('annotation-redact')).toHaveCount(1)
  await expect(page.getByTestId('export-error')).toHaveCount(0)
})

test('a white box paints white', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-WHITE and more words')]))
  const label = await inkOn(page)
  // Cover only SECRET-WHITE: the rest of the line shows the picture has painted.
  const box = { x: 10, y: 10, width: 170, height: 50 }
  expect(label.x + label.width).toBeGreaterThan(box.x + box.width + 40)
  expect(await darkBounds(page, 0, box)).not.toBeNull()
  await page.getByTestId('tool-redact').click()
  await dragOnPage(page, [box.x, box.y], [box.x + box.width, box.y + box.height])
  await page.getByTestId('redact-white').click()
  expect((await storedAnnotations(page))[0].color).toEqual({ r: 1, g: 1, b: 1 })
  const { bytes } = await confirmAndDownload(page)
  expect(await allTextOf(bytes)).not.toContain('SECRET-WHITE')
  const again = await reopen(page, bytes)
  const ink = await inkOn(again)
  expect(ink.x).toBeGreaterThanOrEqual(box.x + box.width - 1)
  expect(await darkBounds(again, 0, box)).toBeNull()
  expect(isWhite(await pixelAt(again, 0, ...centre(box)))).toBe(true)
})

for (const { name, spec } of [
  { name: 'a page rotated 90', spec: { width: 612, height: 792, rotate: 90 as const, label: 'SECRET-ROTATED' } },
  { name: 'a page with a crop box', spec: { width: 612, height: 792, cropBox: [10, 300, 500, 480] as [number, number, number, number], label: 'SECRET-CROPPED' } },
]) {
  test(`works on ${name}`, async ({ page }) => {
    await openPdfInApp(page, await makePdf([spec]))
    const label = await inkOn(page)
    const width = await canvasWidth(page, 0)
    await redactOver(page, label)
    const { bytes } = await confirmAndDownload(page)
    expect(await allTextOf(bytes)).not.toContain(spec.label)

    const again = await reopen(page, bytes)
    const ink = await inkOn(again)
    expect(await canvasWidth(again, 0)).toBe(width)
    // the only ink is the box, and it covers the label
    expect(ink.x).toBeLessThanOrEqual(label.x)
    expect(ink.y).toBeLessThanOrEqual(label.y)
    expect(ink.x + ink.width).toBeGreaterThanOrEqual(label.x + label.width)
    expect(ink.y + ink.height).toBeGreaterThanOrEqual(label.y + label.height)
    expect(ink.width).toBeLessThan(label.width + 20)
    expect(ink.height).toBeLessThan(label.height + 20)
    for (const [fx, fy] of [[0.1, 0.1], [0.5, 0.5], [0.9, 0.9], [0.1, 0.9], [0.9, 0.1]]) {
      expect(isBlack(await pixelAt(again, 0, label.x + label.width * fx, label.y + label.height * fy))).toBe(true)
    }
  })
}

test('several boxes on one page and boxes on two pages are all painted', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-A'), small('SECRET-B')]))
  const boxes: [number, Box][] = [
    [0, { x: 10, y: 10, width: 150, height: 50 }],
    [0, { x: 200, y: 150, width: 100, height: 80 }],
    [1, { x: 10, y: 10, width: 150, height: 50 }],
  ]
  for (const [index, b] of boxes) {
    await page.getByTestId('tool-redact').click()
    await dragOnPage(page, [b.x, b.y], [b.x + b.width, b.y + b.height], index)
  }
  await expect(page.getByTestId('annotation-redact')).toHaveCount(3)
  const { bytes, message } = await confirmAndDownload(page)
  expect(message).toMatch(/3 boxes/)
  expect(message).toMatch(/2 pages/)
  const text = await allTextOf(bytes)
  expect(text).not.toContain('SECRET-A')
  expect(text).not.toContain('SECRET-B')
  const again = await reopen(page, bytes)
  for (const index of [0, 1]) await waitForPaint(again, index)
  for (const [index, b] of boxes) expect(isBlack(await pixelAt(again, index, ...centre(b)))).toBe(true)
  // between the boxes the page stays white
  expect(isWhite(await pixelAt(again, 0, 180, 100))).toBe(true)
})

test('a box running off the edge of the page is clipped and does not fail', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-EDGE')]))
  await redactOver(page, await inkOn(page))
  // move the box so it runs off the left and top edges of the page
  await page.evaluate(() => {
    const store = (window as unknown as { __annotationStore: { getState(): { annotations: { id: string }[] }; update(id: string, p: object): void } }).__annotationStore
    store.update(store.getState().annotations[0].id, { rect: { x: -100, y: 200, width: 300, height: 200 } })
  })
  const { bytes } = await confirmAndDownload(page)
  await expect(page.getByTestId('export-error')).toHaveCount(0)
  expect(await allTextOf(bytes)).not.toContain('SECRET-EDGE')
  const again = await reopen(page, bytes)
  await waitForPaint(again)
  // user space x -100..200, y 200..400 on a 400x300 page: the top-left 200x100 of the page
  expect(isBlack(await pixelAt(again, 0, 2, 2))).toBe(true)
  expect(isBlack(await pixelAt(again, 0, 195, 95))).toBe(true)
  expect(isWhite(await pixelAt(again, 0, 210, 50))).toBe(true)
  expect(isWhite(await pixelAt(again, 0, 100, 110))).toBe(true)
})

test("this app's own edits stay editable on a redacted page", async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-EDIT')]))
  await redactOver(page, await inkOn(page))
  await page.getByTestId('tool-rectangle').click()
  await dragOnPage(page, [60, 150], [260, 220])
  const { bytes } = await confirmAndDownload(page)
  expect(await allTextOf(bytes)).not.toContain('SECRET-EDIT')
  const again = await reopen(page, bytes)
  await expect(again.getByTestId('annotation-rectangle')).toHaveCount(1)
  await expect(again.getByTestId('annotation-redact')).toHaveCount(0)
})

test('ticking Flatten edits as well as redacting works', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('SECRET-FLAT')]))
  await redactOver(page, await inkOn(page))
  await page.getByTestId('tool-rectangle').click()
  await dragOnPage(page, [60, 150], [260, 220])
  await page.getByTestId('flatten-checkbox').check()
  const { bytes, filename, message } = await confirmAndDownload(page)
  expect(message).toContain('permanently removed')
  expect(filename).toMatch(/-flattened\.pdf$/)
  expect(await allTextOf(bytes)).not.toContain('SECRET-FLAT')
  const again = await reopen(page, bytes)
  await expect(again.getByTestId('annotation-rectangle')).toHaveCount(0)
  expect(await storedAnnotations(again)).toHaveLength(0)
  // the rectangle's edge is painted into the page
  await expect.poll(async () => isWhite(await pixelAt(again, 0, 61, 185))).toBe(false)
})

test('a failed picture stops the download and shows the error', async ({ page }) => {
  await page.addInitScript(() => {
    const original = HTMLCanvasElement.prototype.toBlob
    HTMLCanvasElement.prototype.toBlob = function (callback, ...rest) {
      if ((window as unknown as { __failToBlob?: boolean }).__failToBlob) return callback(null)
      return original.call(this, callback, ...rest)
    }
  })
  await openPdfInApp(page, await makePdf([small('SECRET-FAIL')]))
  await redactOver(page, await inkOn(page))
  await page.evaluate(() => { (window as unknown as { __failToBlob?: boolean }).__failToBlob = true })
  page.once('dialog', (d) => void d.accept())
  const downloaded = downloadWithin(page, 1000)
  await page.getByTestId('download-button').click()
  await expect(page.getByTestId('export-error')).toBeVisible()
  expect(await downloaded).toBe(false)
  await expect(page.getByTestId('annotation-redact')).toHaveCount(1)
})

test('with no boxes, no confirmation dialog appears and the download is unchanged', async ({ page }) => {
  await openPdfInApp(page, await makePdf([small('PUBLIC-PLAIN')]))
  await page.getByTestId('tool-rectangle').click()
  await dragOnPage(page, [60, 150], [260, 220])
  const dialogs: string[] = []
  page.on('dialog', (d) => {
    dialogs.push(d.message())
    void d.dismiss()
  })
  const { bytes, filename } = await downloadWithName(page)
  expect(dialogs).toEqual([])
  expect(filename).toBe('sample-annotated.pdf')
  expect(await allTextOf(bytes)).toContain('PUBLIC-PLAIN')
  const doc = await PDFDocument.load(bytes)
  expect(doc.getPage(0).node.Annots()?.size()).toBe(1)
  expect(doc.getPage(0).node.Resources()?.lookupMaybe(PDFName.of('XObject'), PDFDict)?.has(PDFName.of('RedactImg')) ?? false).toBe(false)
})
