import { describe, expect, it } from 'vitest'
import { PDFArray, PDFContentStream, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, PDFString, decodePDFRawStream } from 'pdf-lib'
import { makePdf } from '../../tests/helpers/makePdf'
import type { Annotation, PageImage } from '../model/types'
import { allTextOf } from '../../tests/helpers/allText'
import { makeEncryptedPdf } from '../../tests/helpers/makeEncryptedPdf'
import { ANNOT_KEY } from './annot-data'
import { exportPdf } from './export-pdf'

const base = { page: 0, pageRotation: 0 as const, color: { r: 1, g: 0, b: 0 }, opacity: 0.5 }
const rect = { x: 10, y: 20, width: 100, height: 50 }

async function readAnnots(bytes: Uint8Array, pageIndex = 0) {
  const doc = await PDFDocument.load(bytes)
  const arr = doc.getPage(pageIndex).node.Annots()
  const dicts = (arr?.asArray() ?? []).map((ref) => doc.context.lookup(ref, PDFDict))
  return { doc, dicts }
}
const subtype = (d: PDFDict) => (d.get(PDFName.of('Subtype')) as PDFName).decodeText()
const nm = (d: PDFDict) => d.lookup(PDFName.of('NM'), PDFString).decodeText()
function apText(d: PDFDict): string {
  const ap = d.lookup(PDFName.of('AP'), PDFDict)
  const stream = ap.lookup(PDFName.of('N'), PDFStream)
  return new TextDecoder().decode(stream.getContents())
}

const one = (a: Annotation) => [a]

describe('exportPdf', () => {
  it('writes the interior colour of a filled rectangle and omits it otherwise', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const filled = await exportPdf(src, [
      { ...base, id: 'f', type: 'rectangle', strokeWidth: 2, rect, fill: { r: 0, g: 0, b: 1 } },
      { ...base, id: 'g', type: 'ellipse', strokeWidth: 2, rect, fill: { r: 0, g: 0, b: 1 } },
    ])
    const plain = await exportPdf(src, one({ ...base, id: 'p', type: 'rectangle', strokeWidth: 2, rect }))
    const ic = async (bytes: Uint8Array) => (await readAnnots(bytes)).dicts[0].get(PDFName.of('IC'))
    expect((await ic(filled.bytes))?.toString()).toBe('[ 0 0 1 ]')
    expect((await readAnnots(filled.bytes)).dicts[1].get(PDFName.of('IC'))?.toString()).toBe('[ 0 0 1 ]')
    expect(await ic(plain.bytes)).toBeUndefined()
    expect(apText((await readAnnots(filled.bytes)).dicts[0])).toContain('0 0 1 rg')
  })

  it('writes a native annotation with an appearance stream for each type', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const annotations: Annotation[] = [
      { ...base, id: 'h', type: 'highlight', rect },
      { ...base, id: 'r', type: 'rectangle', strokeWidth: 2, rect },
      { ...base, id: 'e', type: 'ellipse', strokeWidth: 2, rect },
      { ...base, id: 'l', type: 'line', strokeWidth: 2, from: { x: 0, y: 0 }, to: { x: 50, y: 50 } },
      { ...base, id: 'a', type: 'arrow', strokeWidth: 2, from: { x: 0, y: 0 }, to: { x: 50, y: 50 } },
      { ...base, id: 'p', type: 'pen', strokeWidth: 2, points: [{ x: 1, y: 1 }, { x: 9, y: 9 }] },
      { ...base, id: 't', type: 'text', rect, text: 'Hello', fontSize: 12 },
    ]
    const { bytes, problems } = await exportPdf(source, annotations)
    expect(problems).toEqual([])
    const { dicts } = await readAnnots(bytes)
    expect(dicts.map(subtype)).toEqual([
      'Highlight', 'Square', 'Circle', 'Line', 'Line', 'Ink', 'FreeText',
    ])
    expect(dicts.map(nm)).toEqual(['h', 'r', 'e', 'l', 'a', 'p', 't'])
    for (const d of dicts) expect(apText(d).length).toBeGreaterThan(0)
  })

  it('writes type-specific fields', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const { bytes } = await exportPdf(source, [
      { ...base, id: 'h', type: 'highlight', rect },
      { ...base, id: 't', type: 'text', rect, text: 'Hi', fontSize: 12 },
    ])
    const { dicts } = await readAnnots(bytes)
    const quad = dicts[0]!.lookup(PDFName.of('QuadPoints'))!.toString()
    expect(quad).toBe('[ 10 70 110 70 10 20 110 20 ]')
    expect(dicts[1].has(PDFName.of('DA'))).toBe(true)
    expect(dicts[1].has(PDFName.of('C'))).toBe(false)
  })

  it('puts a multiply blend in the highlight appearance resources', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const { bytes } = await exportPdf(source, one({ ...base, id: 'h', type: 'highlight', rect }))
    const { dicts } = await readAnnots(bytes)
    const stream = dicts[0].lookup(PDFName.of('AP'), PDFDict).lookup(PDFName.of('N'), PDFStream)
    expect(stream.dict.toString()).toContain('/BM /Multiply')
  })

  it('places each annotation on its own page', async () => {
    const source = await makePdf([{ width: 612, height: 792 }, { width: 612, height: 792 }])
    const { bytes } = await exportPdf(source, one({ ...base, id: 'x', page: 1, type: 'highlight', rect }))
    expect((await readAnnots(bytes, 0)).dicts).toHaveLength(0)
    expect((await readAnnots(bytes, 1)).dicts).toHaveLength(1)
  })

  it('never modifies the original bytes', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const copy = source.slice()
    await exportPdf(source, one({ ...base, id: 'h', type: 'highlight', rect }))
    expect(source).toEqual(copy)
  })

  it('keeps existing annotations, including those from a previous export', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const first = await exportPdf(source, one({ ...base, id: 'a', type: 'highlight', rect }))
    const second = await exportPdf(first.bytes, one({ ...base, id: 'b', type: 'rectangle', strokeWidth: 2, rect }))
    const { dicts } = await readAnnots(second.bytes)
    expect(dicts.map(nm)).toEqual(['a', 'b'])
  })

  it('reports an error for a bad page but still writes the others', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const { bytes, problems } = await exportPdf(source, [
      { ...base, id: 'bad', page: 5, type: 'highlight', rect },
      { ...base, id: 'ok', type: 'highlight', rect },
    ])
    expect(problems).toHaveLength(1)
    expect(problems[0]).toMatchObject({ annotationId: 'bad', severity: 'error' })
    expect((await readAnnots(bytes)).dicts.map(nm)).toEqual(['ok'])
  })

  it('warns about unsupported characters and clipped text, but still exports', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const { bytes, problems } = await exportPdf(source, [
      { ...base, id: 'emoji', type: 'text', rect, text: 'Hi 😀', fontSize: 12 },
      { ...base, id: 'long', type: 'text', rect: { x: 0, y: 0, width: 60, height: 20 }, text: 'one two three four five six seven', fontSize: 12 },
    ])
    expect(problems.map((p) => [p.annotationId, p.severity])).toEqual([['emoji', 'warning'], ['long', 'warning']])
    expect(problems[0].message).toContain('😀')
    expect((await readAnnots(bytes)).dicts).toHaveLength(2)
  })

  it('keeps text upright on a rotated page', async () => {
    const source = await makePdf([{ width: 612, height: 792, rotate: 90 }])
    const { bytes } = await exportPdf(source, one({ ...base, id: 't', pageRotation: 90, type: 'text', rect: { x: 100, y: 200, width: 50, height: 30 }, text: 'Hi', fontSize: 10 }))
    const { dicts } = await readAnnots(bytes)
    expect(apText(dicts[0])).toContain('0 1 -1 0 150 200 cm')
  })
})

describe('exportPdf edge cases', () => {
  it('skips a pen annotation with no points without error or annotation object', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const { bytes, problems } = await exportPdf(source, [
      { ...base, id: 'empty', type: 'pen', strokeWidth: 2, points: [] },
      { ...base, id: 'ok', type: 'highlight', rect },
    ])
    expect(problems).toEqual([])
    expect((await readAnnots(bytes)).dicts.map(nm)).toEqual(['ok'])
  })

  it('does not crash on emoji, CJK, curly quotes and tabs, and reports what was replaced', async () => {
    const source = await makePdf([{ width: 612, height: 792 }])
    const big = { x: 0, y: 0, width: 400, height: 200 }
    const { bytes, problems } = await exportPdf(source, [
      { ...base, id: 'cjk', type: 'text', rect: big, text: '日本語 \u{1F600}', fontSize: 12 },
      { ...base, id: 'quotes', type: 'text', rect: big, text: '\u201Cquoted\u201D \u2019s', fontSize: 12 },
      { ...base, id: 'tab', type: 'text', rect: big, text: 'a\tb', fontSize: 12 },
    ])
    expect(problems.map((p) => [p.annotationId, p.severity])).toEqual([['cjk', 'warning'], ['tab', 'warning']])
    expect(problems[0].message).toContain('日')
    const { dicts } = await readAnnots(bytes)
    expect(dicts).toHaveLength(3)
    expect(apText(dicts[1])).toContain('\\223quoted\\224')
    expect(apText(dicts[2])).toContain('(a b)')
  })

  it('appends to a page whose original file already has annotations', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([612, 792])
    const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 10, 10] }))
    page.node.set(PDFName.of('Annots'), doc.context.obj([link]))
    const source = await doc.save()
    const { bytes } = await exportPdf(source, one({ ...base, id: 'n', type: 'highlight', rect }))
    const { dicts } = await readAnnots(bytes)
    expect(dicts.map(subtype)).toEqual(['Link', 'Highlight'])
  })
})

describe('QuadPoints on rotated pages', () => {
  const r = { x: 10, y: 20, width: 100, height: 50 }
  const cases: [0 | 90 | 180 | 270, string][] = [
    [0, '[ 10 70 110 70 10 20 110 20 ]'],
    [90, '[ 10 20 10 70 110 20 110 70 ]'],
    [180, '[ 110 20 10 20 110 70 10 70 ]'],
    [270, '[ 110 70 110 20 10 70 10 20 ]'],
  ]
  for (const [rot, expected] of cases) {
    it(`derives QuadPoints from the screen frame at rotation ${rot}`, async () => {
      const source = await makePdf([{ width: 612, height: 792, rotate: rot }])
      const anns: Annotation[] = [{ ...base, id: 'highlight', pageRotation: rot, type: 'highlight', rect: r }]
      const { bytes } = await exportPdf(source, anns)
      const { dicts } = await readAnnots(bytes)
      for (const d of dicts) {
        expect(d.lookup(PDFName.of('QuadPoints'))!.toString()).toBe(expected)
        expect(d.lookup(PDFName.of('Rect'))!.toString()).toBe('[ 10 20 110 70 ]')
      }
    })
  }

  it('does not leak an annotation onto another page that shares the same indirect /Annots array', async () => {
    const src = await PDFDocument.create()
    const p1 = src.addPage([200, 200])
    const p2 = src.addPage([200, 200])
    const existing = src.context.register(src.context.obj({ Type: 'Annot', Subtype: 'Square', Rect: [0, 0, 10, 10], NM: PDFString.of('old') }))
    const shared = src.context.register(src.context.obj([existing]))
    p1.node.set(PDFName.of('Annots'), shared)
    p2.node.set(PDFName.of('Annots'), shared)
    const source = await src.save()

    const { bytes } = await exportPdf(source, one({ ...base, id: 'new', type: 'rectangle', strokeWidth: 2, rect }))
    const first = (await readAnnots(bytes, 0)).dicts.map(nm)
    const second = (await readAnnots(bytes, 1)).dicts.map(nm)
    expect(first).toEqual(['old', 'new'])
    expect(second).toEqual(['old'])
  })

  it('explains in plain words why an encrypted PDF cannot be exported', async () => {
    const source = makeEncryptedPdf('', 'owner')
    await expect(exportPdf(source, one({ ...base, id: 'a', type: 'rectangle', strokeWidth: 2, rect }))).rejects.toThrow(
      'This PDF is protected and cannot be annotated here.',
    )
  })
})

async function pageContent(bytes: Uint8Array, pageIndex = 0): Promise<string> {
  const doc = await PDFDocument.load(bytes)
  const contents = doc.getPage(pageIndex).node.Contents()
  const streams = contents instanceof PDFArray ? contents.asArray().map((r) => doc.context.lookup(r)) : [contents]
  const dec = new TextDecoder('latin1')
  return streams
    .map((s) => {
      if (s instanceof PDFRawStream) return dec.decode(decodePDFRawStream(s).decode())
      if (s instanceof PDFContentStream || s instanceof PDFStream) return dec.decode(s.getContents())
      return ''
    })
    .join('\n')
}

describe('exportPdf with flatten', () => {
  const square: Annotation = { ...base, id: 'r', type: 'rectangle', strokeWidth: 2, rect }

  it('draws edits into the page and writes no annotations', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const { bytes, problems } = await exportPdf(src, [square], { flatten: true })
    expect(problems).toEqual([])
    expect((await readAnnots(bytes)).dicts).toEqual([])
    expect(await pageContent(bytes)).toMatch(/\/\S+ Do/)
    expect(new TextDecoder('latin1').decode(bytes)).not.toContain(ANNOT_KEY)
  })

  it('keeps the highlight multiply blend in the drawn XObject', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const { bytes } = await exportPdf(src, [{ ...base, id: 'h', type: 'highlight', rect }], { flatten: true })
    const doc = await PDFDocument.load(bytes)
    const xobjects = doc.getPage(0).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict)
    const drawn = xobjects.values().map((v) => doc.context.lookup(v, PDFStream))
    expect(drawn.some((s) => s.dict.toString().includes('/BM /Multiply'))).toBe(true)
  })

  it('isolates the page’s own graphics state from the flattened drawing', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([200, 200])
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream('2 0 0 2 0 0 cm')))
    const src = await doc.save()
    const content = await pageContent((await exportPdf(src, [square], { flatten: true })).bytes)
    const cm = content.indexOf('2 0 0 2 0 0 cm')
    const close = content.indexOf('Q', cm)
    expect(content.trimStart().startsWith('q')).toBe(true)
    expect(close).toBeGreaterThan(cm)
    expect(content.search(/\/\S+ Do/)).toBeGreaterThan(close)
  })

  it('leaves annotations already in the file and pages without edits untouched', async () => {
    const src = await makePdf([{ width: 200, height: 200 }, { width: 200, height: 200 }])
    const withOld = (await exportPdf(src, [{ ...square, id: 'old' }])).bytes
    const { bytes } = await exportPdf(withOld, [square], { flatten: true })
    expect((await readAnnots(bytes, 0)).dicts.map(nm)).toEqual(['old'])
    expect(await pageContent(bytes, 1)).toBe(await pageContent(withOld, 1))
  })

  it('draws only on its own page when pages share one content array', async () => {
    const doc = await PDFDocument.create()
    const shared = doc.context.register(doc.context.obj([doc.context.register(doc.context.stream('0 0 m 10 10 l S'))]))
    for (let i = 0; i < 2; i++) doc.addPage([200, 200]).node.set(PDFName.of('Contents'), shared)
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [square], { flatten: true })
    expect(await pageContent(bytes, 0)).toMatch(/\/\S+ Do/)
    expect(await pageContent(bytes, 1)).not.toMatch(/ Do/)
  })

  it('still reports text Helvetica cannot show', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const { problems } = await exportPdf(src, [{ ...base, id: 't', type: 'text', rect, text: 'Hi 😀', fontSize: 12 }], { flatten: true })
    expect(problems.map((p) => p.severity)).toContain('warning')
    expect(problems[0].message).toContain('😀')
  })
})

describe('exportPdf with redaction', () => {
  // A 2x2 grey PNG.
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAAC0lEQVR4nGNgQAYAAA4AAamRc7EAAAAASUVORK5CYII='), (c) => c.charCodeAt(0))
  const picture: PageImage = { png, view: [0, 0, 200, 200] }
  const box = (page = 0): Annotation => ({ id: `x${page}`, page, pageRotation: 0, color: { r: 0, g: 0, b: 0 }, opacity: 1, type: 'redact', rect })
  /** Options to redact `pages` of `src`, with each picture covering the page's visible box, as the editor makes them. */
  async function redacting(src: Uint8Array, ...pages: number[]) {
    const doc = await PDFDocument.load(src)
    const viewOf = (i: number): PageImage['view'] => {
      if (i >= doc.getPageCount()) return picture.view
      const { x, y, width, height } = doc.getPage(i).getCropBox()
      return [x, y, x + width, y + height]
    }
    return {
      expectedPageCount: doc.getPageCount(),
      redactedPages: new Map(pages.map((p) => [p, { png, view: viewOf(p) }])),
    }
  }
  const square: Annotation = { ...base, id: 'r', type: 'rectangle', strokeWidth: 2, rect }

  async function resourcesOf(bytes: Uint8Array, pageIndex = 0) {
    const doc = await PDFDocument.load(bytes)
    const res = doc.getPage(pageIndex).node.Resources()!
    const xobjects = res.lookupMaybe(PDFName.of('XObject'), PDFDict)
    const subtypes = (xobjects?.values() ?? []).map((v) => (doc.context.lookup(v, PDFStream).dict.get(PDFName.of('Subtype')) as PDFName).decodeText())
    return { res, subtypes }
  }

  it('replaces the redacted page and leaves other pages untouched', async () => {
    const src = await makePdf([{ width: 200, height: 200, label: 'SECRET-ONE' }, { width: 200, height: 200, label: 'PUBLIC-TWO' }])
    expect(await allTextOf(src)).toContain('SECRET-ONE')
    const { bytes, problems } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(problems).toEqual([])
    const text = await allTextOf(bytes)
    expect(text).not.toContain('SECRET-ONE')
    expect(text).toContain('PUBLIC-TWO')
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
    expect(await pageContent(bytes, 0)).toBe('q 200 0 0 200 0 0 cm /RedactImg Do Q')
    const { res, subtypes } = await resourcesOf(bytes)
    expect(subtypes).toEqual(['Image'])
    expect(res.keys().map((k) => k.decodeText())).toEqual(['XObject'])
  })

  it('draws the picture over the visible area given', async () => {
    const src = await makePdf([{ width: 300, height: 400, cropBox: [10, 20, 100, 150] }])
    const { bytes } = await exportPdf(src, [box(0)], { expectedPageCount: 1, redactedPages: new Map([[0, { png, view: [10, 20, 110, 170] }]]) })
    expect(await pageContent(bytes)).toBe('q 100 0 0 150 10 20 cm /RedactImg Do Q')
  })

  it('the redacted page keeps its size, rotation and crop', async () => {
    const src = await makePdf([{ width: 300, height: 400, rotate: 90, cropBox: [10, 20, 100, 150] }])
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    const before = (await PDFDocument.load(src)).getPage(0)
    const after = (await PDFDocument.load(bytes)).getPage(0)
    expect(after.getRotation().angle).toBe(90)
    expect(after.getCropBox()).toEqual(before.getCropBox())
    expect(after.getMediaBox()).toEqual(before.getMediaBox())
  })

  it('keeps a size the page inherits from its parent', async () => {
    const doc = await PDFDocument.create()
    const page = doc.addPage([300, 400])
    page.node.delete(PDFName.of('MediaBox'))
    doc.catalog.Pages().set(PDFName.of('MediaBox'), doc.context.obj([0, 0, 300, 400]))
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect((await PDFDocument.load(bytes)).getPage(0).getSize()).toEqual({ width: 300, height: 400 })
  })

  it('removes every stream of the page and keeps a stream another page still uses', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const own = ctx.register(ctx.stream('BT /F1 12 Tf 10 10 Td (SECRET-RAW) Tj ET'))
    const shared = ctx.register(ctx.stream('BT /F1 12 Tf 10 50 Td (PUBLIC-SHARED) Tj ET'))
    const sharedArray = ctx.register(ctx.obj([shared]))
    doc.addPage([200, 200]).node.set(PDFName.of('Contents'), ctx.obj([own, shared]))
    doc.addPage([200, 200]).node.set(PDFName.of('Contents'), sharedArray)
    const src = await doc.save({ useObjectStreams: false })
    expect(new TextDecoder('latin1').decode(src)).toContain('SECRET-RAW')
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    const raw = new TextDecoder('latin1').decode(bytes)
    expect(raw).not.toContain('SECRET-')
    expect(await allTextOf(bytes)).not.toContain('SECRET-')
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
  })

  it('drops annotations from other apps on a redacted page, including their text', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const noted = (await exportPdf(src, [{ ...base, id: 'n', type: 'text', rect, text: 'SECRET-NOTE', fontSize: 12 }])).bytes
    expect(await allTextOf(noted)).toContain('SECRET-NOTE')
    const { bytes } = await exportPdf(noted, [box(0)], await redacting(noted, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-NOTE')
    expect((await readAnnots(bytes)).dicts).toEqual([])
  })

  it('drops rich text and popups of annotations on a redacted page', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const page = doc.addPage([200, 200])
    const popup = ctx.register(ctx.obj({ Type: 'Annot', Subtype: 'Popup', Rect: [0, 0, 10, 10], Contents: PDFString.of('SECRET-POPUP') }))
    const note = ctx.register(ctx.obj({
      Type: 'Annot', Subtype: 'Text', Rect: [0, 0, 10, 10], Contents: PDFString.of('SECRET-TEXT'),
      RC: PDFString.of('<body>SECRET-RICH</body>'), Popup: popup,
    }))
    page.node.set(PDFName.of('Annots'), ctx.obj([note, popup]))
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-')
  })

  it('drops form fields on a redacted page, including their values', async () => {
    const doc = await PDFDocument.create()
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    const form = doc.getForm()
    const secret = form.createTextField('secret')
    secret.setText('SECRET-FORM')
    secret.addToPage(p0, { x: 10, y: 10, width: 150, height: 30 })
    const kept = form.createTextField('kept')
    kept.setText('PUBLIC-FORM')
    kept.addToPage(p1, { x: 10, y: 10, width: 150, height: 30 })
    // XFA keeps its own copy of the values, and the calculation order points at the fields. Added after
    // a reload, because pdf-lib's form API drops XFA when it saves.
    const reloaded = await PDFDocument.load(await doc.save())
    const ctx = reloaded.context
    const acroForm = reloaded.catalog.lookup(PDFName.of('AcroForm'), PDFDict)
    acroForm.set(PDFName.of('XFA'), ctx.register(ctx.stream('<xfa:datasets><secret>SECRET-FORM-XFA</secret></xfa:datasets>')))
    acroForm.set(PDFName.of('CO'), ctx.obj([secret.ref, kept.ref]))
    reloaded.catalog.set(PDFName.of('NeedsRendering'), ctx.obj(true))
    const src = await reloaded.save()
    expect(await allTextOf(src)).toContain('SECRET-FORM-XFA')
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-FORM')
    const out = await PDFDocument.load(bytes)
    expect(out.getForm().getFields().map((f) => f.getName())).toEqual(['kept'])
    expect(out.getForm().getTextField('kept').getText()).toBe('PUBLIC-FORM')
    const co = out.catalog.lookup(PDFName.of('AcroForm'), PDFDict).lookup(PDFName.of('CO'), PDFArray)
    expect(co.asArray()).toEqual([out.getForm().getTextField('kept').ref])
    expect(out.catalog.has(PDFName.of('NeedsRendering'))).toBe(false)
  })

  it('keeps a field whose other widget is on a page that is not redacted', async () => {
    const doc = await PDFDocument.create()
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    const field = doc.getForm().createTextField('both')
    field.setText('PUBLIC-BOTH')
    field.addToPage(p0, { x: 10, y: 10, width: 150, height: 30 })
    field.addToPage(p1, { x: 10, y: 10, width: 150, height: 30 })
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    const out = await PDFDocument.load(bytes)
    const kept = out.getForm().getTextField('both')
    expect(kept.getText()).toBe('PUBLIC-BOTH')
    expect(kept.acroField.getWidgets()).toHaveLength(1)
  })

  it('drops the page thumbnail, metadata and private data', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const page = doc.addPage([200, 200])
    page.node.set(PDFName.of('Thumb'), ctx.register(ctx.stream('SECRET-THUMB')))
    page.node.set(PDFName.of('Metadata'), ctx.register(ctx.stream('<x>SECRET-META</x>', { Type: 'Metadata', Subtype: 'XML' })))
    page.node.set(PDFName.of('PieceInfo'), ctx.obj({ App: { Private: PDFString.of('SECRET-PIECE') } }))
    const src = await doc.save()
    for (const s of ['SECRET-THUMB', 'SECRET-META', 'SECRET-PIECE']) expect(await allTextOf(src)).toContain(s)
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-')
    const keys = (await PDFDocument.load(bytes)).getPage(0).node.keys().map((k) => k.decodeText())
    expect(keys.sort()).toEqual(['Contents', 'MediaBox', 'Parent', 'Resources', 'Type'])
  })

  it('drops the tagged structure that describes a redacted page', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const page = doc.addPage([200, 200])
    const elem = ctx.register(ctx.obj({ Type: 'StructElem', S: 'P', Pg: page.ref, ActualText: PDFString.of('SECRET-TAG'), K: 0 }))
    doc.catalog.set(PDFName.of('StructTreeRoot'), ctx.register(ctx.obj({ Type: 'StructTreeRoot', K: [elem] })))
    doc.catalog.set(PDFName.of('MarkInfo'), ctx.obj({ Marked: true }))
    const src = await doc.save()
    expect(await allTextOf(src)).toContain('SECRET-TAG')
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-TAG')
  })

  /**
   * Two pages whose resources list a form with secret text drawn only by page 0 and a public form drawn
   * only by page 1. `where` says how the resources are shared.
   */
  async function sharedResourcesPdf(where: 'shared' | 'inherited' | 'form' | 'dr', page1Filter?: string) {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const form = (text: string) => ctx.register(ctx.stream(`BT 10 10 Td (${text}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] }))
    const scan = ctx.register(ctx.stream('SECRET-SCAN', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }))
    const secretForm = form('SECRET-FORMX')
    const publicForm = form('PUBLIC-FORMX')
    const res = ctx.register(ctx.obj({ XObject: { Fm0: secretForm, Fm1: publicForm, Im0: scan } }))
    const p0 = doc.addPage([200, 200])
    const p1 = doc.addPage([200, 200])
    p0.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm0 Do /Im0 Do')))
    const c1 = page1Filter ? ctx.stream('/Fm1 Do', { Filter: page1Filter }) : ctx.stream('/Fm1 Do')
    p1.node.set(PDFName.of('Contents'), ctx.register(c1))
    for (const p of [p0, p1]) p.node.set(PDFName.of('Resources'), res)
    if (where === 'inherited') {
      for (const p of [p0, p1]) p.node.delete(PDFName.of('Resources'))
      doc.catalog.Pages().set(PDFName.of('Resources'), res)
    }
    if (where === 'form') {
      // Page 1 draws only Fm1, whose own resources are the shared dictionary.
      ctx.lookup(publicForm, PDFStream).dict.set(PDFName.of('Resources'), res)
    }
    if (where === 'dr') {
      p1.node.set(PDFName.of('Resources'), ctx.obj({ XObject: { Fm1: publicForm } }))
      doc.catalog.set(PDFName.of('AcroForm'), ctx.obj({ Fields: [], DR: res }))
    }
    const src = await doc.save()
    const text = await allTextOf(src)
    expect(text).toContain('SECRET-FORMX')
    expect(text).toContain('SECRET-SCAN')
    return src
  }

  async function expectPage1Intact(src: Uint8Array, bytes: Uint8Array) {
    const text = await allTextOf(bytes)
    expect(text).not.toContain('SECRET-FORMX')
    expect(text).not.toContain('SECRET-SCAN')
    expect(text).toContain('PUBLIC-FORMX')
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
    const doc = await PDFDocument.load(bytes)
    const xobjects = doc.getPage(1).node.Resources()!.lookup(PDFName.of('XObject'), PDFDict)
    const fm1 = doc.context.lookup(xobjects.get(PDFName.of('Fm1')), PDFStream)
    expect(new TextDecoder('latin1').decode(fm1.getContents())).toContain('PUBLIC-FORMX')
  }

  for (const where of ['shared', 'inherited', 'form', 'dr'] as const) {
    it(`removes a form and an image only the redacted page drew, from ${where} resources`, async () => {
      const src = await sharedResourcesPdf(where)
      const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
      await expectPage1Intact(src, bytes)
    })
  }

  /** A TrueType font with an embedded font program, as most real files have. */
  function embeddedFont(ctx: PDFDocument['context'], base: string) {
    const file = ctx.register(ctx.stream('glyph data', { Length1: 10 }))
    const descriptor = ctx.register(ctx.obj({ Type: 'FontDescriptor', FontName: base, FontFile2: file }))
    return ctx.register(ctx.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: base, FontDescriptor: descriptor }))
  }

  async function page1Resources(bytes: Uint8Array) {
    const doc = await PDFDocument.load(bytes)
    const res = doc.getPage(1).node.Resources()!
    const keys = (kind: string) => (res.lookupMaybe(PDFName.of(kind), PDFDict)?.keys() ?? []).map((k) => k.decodeText()).sort()
    return { res, keys }
  }

  it('keeps what a form with no resources of its own uses from the page that draws it', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const secret = ctx.register(ctx.stream('BT 10 10 Td (SECRET-FORMX) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] }))
    const image = ctx.register(ctx.stream('pixels', { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }))
    // No /Resources: it uses F1 and Im1 from the page it is drawn on.
    const legacy = ctx.register(ctx.stream('BT /F1 12 Tf 10 10 Td (PUBLIC-LEGACY) Tj ET /Im1 Do', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] }))
    const res = ctx.register(ctx.obj({ XObject: { Fm0: secret, Fm2: legacy, Im1: image }, Font: { F1: embeddedFont(ctx, 'Shared') } }))
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    p0.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm0 Do')))
    p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm2 Do')))
    for (const p of [p0, p1]) p.node.set(PDFName.of('Resources'), res)
    const src = await doc.save()
    expect(await allTextOf(src)).toContain('SECRET-FORMX')
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-FORMX')
    const { keys } = await page1Resources(bytes)
    expect(keys('XObject')).toEqual(['Fm2', 'Im1'])
    expect(keys('Font')).toEqual(['F1'])
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
  })

  it('keeps default colour spaces, which content uses without naming them, and colour profiles', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const secret = ctx.register(ctx.stream('BT 10 10 Td (SECRET-FORMX) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] }))
    // DefaultRGB's tint transform is a stream the redacted page reaches too; CS0 (an ICC profile) is
    // listed but not used by page 1, and a profile is colour data, so it is not removed either.
    const tint = ctx.register(ctx.stream('{ }', { FunctionType: 4, Domain: [0, 1, 0, 1, 0, 1], Range: [0, 1, 0, 1, 0, 1] }))
    const icc = ctx.register(ctx.stream('profile', { N: 3 }))
    const res = ctx.register(ctx.obj({
      XObject: { Fm0: secret },
      ColorSpace: { DefaultRGB: ['DeviceN', ['R', 'G', 'B'], 'DeviceRGB', tint], CS0: ['ICCBased', icc] },
    }))
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    p0.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm0 Do')))
    p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('1 0 0 rg 0 0 10 10 re f')))
    for (const p of [p0, p1]) p.node.set(PDFName.of('Resources'), res)
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-FORMX')
    expect((await page1Resources(bytes)).keys('ColorSpace')).toEqual(['CS0', 'DefaultRGB'])
  })

  it('leaves another page’s resources alone when it only shares fonts with the redacted page', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const [f1, f2] = [embeddedFont(ctx, 'Body'), embeddedFont(ctx, 'Head')]
    const secret = ctx.register(ctx.stream('BT /F1 12 Tf 10 10 Td (SECRET-FORMX) Tj ET', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 200] }))
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    p0.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: f1, F2: f2 }, XObject: { Fm0: secret } }))
    p0.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Fm0 Do BT /F2 12 Tf (SECRET-HEAD) Tj ET')))
    // Page 1 lists F2 without drawing with it: still not ours to remove.
    p1.node.set(PDFName.of('Resources'), ctx.obj({ Font: { F1: f1, F2: f2 } }))
    p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('BT /F1 12 Tf 10 10 Td (PUBLIC-BODY) Tj ET')))
    const src = await doc.save()
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-')
    const before = (await PDFDocument.load(src)).getPage(1).node.Resources()!.toString()
    expect((await page1Resources(bytes)).res.toString()).toBe(before)
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
  })

  it('refuses to export when it cannot tell what another page sharing the resources draws', async () => {
    const src = await sharedResourcesPdf('shared', 'JBIG2Decode')
    await expect(exportPdf(src, [box(0)], await redacting(src, 0))).rejects.toThrow(/could not read page 2/)
  })

  it('keeps this app’s own edits on a redacted page', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const { bytes } = await exportPdf(src, [box(0), square], await redacting(src, 0))
    expect((await readAnnots(bytes)).dicts.map(subtype)).toEqual(['Square'])
    const flat = (await exportPdf(src, [box(0), square], { ...(await redacting(src, 0)), flatten: true })).bytes
    expect((await readAnnots(flat)).dicts).toEqual([])
    expect((await resourcesOf(flat)).subtypes.sort()).toEqual(['Form', 'Image'])
  })

  it('throws when a page has a box and no picture', async () => {
    const src = await makePdf([{ width: 200, height: 200 }, { width: 200, height: 200 }])
    await expect(exportPdf(src, [box(0)])).rejects.toThrow(/picture of page 1/)
    await expect(exportPdf(src, [box(0), box(1)], await redacting(src, 0))).rejects.toThrow('Redaction needs a picture of page 2.')
  })

  it('redacts exactly the pages it has pictures for', async () => {
    const src = await makePdf([{ width: 200, height: 200, label: 'SECRET-ONE' }])
    const { bytes } = await exportPdf(src, [], await redacting(src, 0))
    expect(await allTextOf(bytes)).not.toContain('SECRET-ONE')
  })

  it('throws for a picture with no visible area', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    const flat: PageImage = { png, view: [0, 0, 200, 0] }
    await expect(exportPdf(src, [box(0)], { expectedPageCount: 1, redactedPages: new Map([[0, flat]]) })).rejects.toThrow('The picture of page 1 has no visible area.')
  })

  it('refuses to redact when a page in the page tree is not marked as a page', async () => {
    // pdf.js shows a page-tree leaf with no /Type as a page; pdf-lib skips it, so indexes would differ.
    const doc = await PDFDocument.create()
    for (const label of ['ONE', 'TWO', 'THREE']) {
      const page = doc.addPage([200, 200])
      page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.stream(`BT (SECRET-${label}) Tj ET`)))
    }
    doc.getPage(1).node.delete(PDFName.of('Type'))
    const src = await doc.save()
    const view: PageImage['view'] = [0, 0, 200, 200]
    for (const expectedPageCount of [3, 2]) {
      await expect(exportPdf(src, [box(1)], { expectedPageCount, redactedPages: new Map([[1, { png, view }]]) }))
        .rejects.toThrow('Redaction stopped: the pages of this PDF could not be matched safely, so nothing was exported.')
    }
  })

  it('refuses to redact when the page count differs from what the viewer shows, or is not given', async () => {
    const src = await makePdf([{ width: 200, height: 200 }, { width: 200, height: 200 }])
    const options = await redacting(src, 0)
    await expect(exportPdf(src, [box(0)], { ...options, expectedPageCount: 3 }))
      .rejects.toThrow('Redaction stopped: the pages of this PDF could not be matched safely, so nothing was exported.')
    await expect(exportPdf(src, [box(0)], { redactedPages: options.redactedPages }))
      .rejects.toThrow('Redaction needs the number of pages the viewer shows.')
    expect((await exportPdf(src, [box(0)], options)).bytes.length).toBeGreaterThan(0)
  })

  it('refuses a picture that does not cover the page’s visible box', async () => {
    const src = await makePdf([{ width: 300, height: 400, cropBox: [10, 20, 100, 150] }])
    const wrong: PageImage = { png, view: [0, 0, 300, 400] }
    await expect(exportPdf(src, [box(0)], { expectedPageCount: 1, redactedPages: new Map([[0, wrong]]) }))
      .rejects.toThrow('The picture of page 1 does not match the page’s visible area.')
  })

  it('removes marked-content properties only the redacted page used, from shared resources', async () => {
    const doc = await PDFDocument.create()
    const ctx = doc.context
    const res = ctx.register(ctx.obj({
      Properties: { MC0: { ActualText: PDFString.of('SECRET-ACTUAL') }, MC1: { ActualText: PDFString.of('PUBLIC-ACTUAL') } },
    }))
    const [p0, p1] = [doc.addPage([200, 200]), doc.addPage([200, 200])]
    p0.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Span /MC0 BDC 0 0 10 10 re f EMC')))
    p1.node.set(PDFName.of('Contents'), ctx.register(ctx.stream('/Span /MC1 BDC 0 0 10 10 re f EMC')))
    for (const p of [p0, p1]) p.node.set(PDFName.of('Resources'), res)
    const src = await doc.save()
    expect(await allTextOf(src)).toContain('SECRET-ACTUAL')
    const { bytes } = await exportPdf(src, [box(0)], await redacting(src, 0))
    const text = await allTextOf(bytes)
    expect(text).not.toContain('SECRET-ACTUAL')
    expect(text).toContain('PUBLIC-ACTUAL')
    expect((await page1Resources(bytes)).keys('Properties')).toEqual(['MC1'])
    expect(await pageContent(bytes, 1)).toBe(await pageContent(src, 1))
  })

  it('places this app’s own edits on a rotated or cropped redacted page exactly as without redaction', async () => {
    const src = await makePdf([
      { width: 300, height: 400, rotate: 90, cropBox: [10, 20, 200, 300] },
      { width: 300, height: 400, cropBox: [30, 40, 200, 300] },
    ])
    const edits: Annotation[] = [0, 1].flatMap((page) => [
      { ...base, page, pageRotation: page === 0 ? (90 as const) : (0 as const), id: `r${page}`, type: 'rectangle' as const, strokeWidth: 2, rect: { x: 50, y: 60, width: 80, height: 40 } },
      { ...base, page, pageRotation: page === 0 ? (90 as const) : (0 as const), id: `t${page}`, type: 'text' as const, rect: { x: 40, y: 100, width: 120, height: 30 }, text: 'Hi', fontSize: 12 },
    ])
    const plain = (await exportPdf(src, edits)).bytes
    const { bytes } = await exportPdf(src, [box(0), box(1), ...edits], await redacting(src, 0, 1))
    const rects = async (b: Uint8Array, page: number) =>
      (await readAnnots(b, page)).dicts.map((d) => `${subtype(d)} ${d.lookup(PDFName.of('Rect'))!.toString()}`)
    const before = await PDFDocument.load(src)
    const after = await PDFDocument.load(bytes)
    for (const page of [0, 1]) {
      expect(await rects(bytes, page)).toEqual(await rects(plain, page))
      expect((await rects(bytes, page)).map((r) => r.split(' ')[0])).toEqual(['Square', 'FreeText'])
      expect(after.getPage(page).getRotation().angle).toBe(before.getPage(page).getRotation().angle)
      expect(after.getPage(page).getCropBox()).toEqual(before.getPage(page).getCropBox())
    }
    expect(after.getPage(0).getRotation().angle).toBe(90)
  })

  it('throws for a picture of a page the file does not have', async () => {
    const src = await makePdf([{ width: 200, height: 200 }])
    await expect(exportPdf(src, [box(3)], await redacting(src, 3))).rejects.toThrow('Page 4 does not exist in this document.')
  })
})
