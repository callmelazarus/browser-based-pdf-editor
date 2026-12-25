import { describe, expect, it } from 'vitest'
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFRawStream, PDFStream, decodePDFRawStream } from 'pdf-lib'
import { makePdf } from '../../tests/helpers/makePdf'
import { removeUnreachable } from './prune'

const hex = (t: string) => [...t].map((c) => c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')).join('')
const latin1 = (b: Uint8Array) => new TextDecoder('latin1').decode(b)

function streamText(stream: PDFStream): string {
  const bytes = stream instanceof PDFRawStream ? decodePDFRawStream(stream).decode() : stream.getContents()
  return latin1(bytes)
}

function pageTexts(doc: PDFDocument): string[] {
  return doc.getPages().map((p) => {
    const c = p.node.lookup(PDFName.of('Contents'))
    const streams = c instanceof PDFArray ? c.asArray().map((r) => doc.context.lookup(r)) : [c]
    return streams.map((s) => streamText(s as PDFStream)).join('\n')
  })
}

/** All decoded stream text in the document, wherever the streams hang. */
function allStreamText(doc: PDFDocument): string {
  return doc.context
    .enumerateIndirectObjects()
    .map(([, o]) => (o instanceof PDFStream ? streamText(o) : ''))
    .join('\n')
}

describe('removeUnreachable', () => {
  it('removes an object nothing points to', async () => {
    const doc = await PDFDocument.load(await makePdf([{ width: 200, height: 200 }]))
    doc.context.register(doc.context.stream('SECRET'))
    const reloaded = await PDFDocument.load(await doc.save())
    expect(allStreamText(reloaded)).toContain('SECRET')
    expect(removeUnreachable(reloaded)).toBeGreaterThanOrEqual(1)
    expect(latin1(await reloaded.save())).not.toContain('SECRET')
  })

  it('keeps everything that is reachable', async () => {
    const bytes = await makePdf([
      { width: 200, height: 200, label: 'Alpha' },
      { width: 200, height: 200, label: 'Beta' },
      { width: 200, height: 200, label: 'Gamma' },
    ])
    const doc = await PDFDocument.load(bytes) // objects come from an object stream
    const before = pageTexts(doc)
    removeUnreachable(doc)
    const out = await PDFDocument.load(await doc.save())
    expect(out.getPageCount()).toBe(3)
    const after = pageTexts(out)
    expect(after).toEqual(before)
    expect(after[1]).toContain(hex('Beta'))
  })

  it('follows references through arrays, dictionaries and stream dictionaries', async () => {
    const doc = await PDFDocument.load(await makePdf([{ width: 200, height: 200 }]))
    const font = doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Courier' })
    const fontRef = doc.context.register(font)
    // font hangs off: page Resources -> array -> stream dict -> dict -> font
    const stream = doc.context.stream('x', { Extra: fontRef })
    const streamRef = doc.context.register(stream)
    const arrRef = doc.context.register(doc.context.obj([streamRef]))
    doc.getPage(0).node.set(PDFName.of('Marker'), arrRef)

    const removed = removeUnreachable(doc)
    expect(removed).toBe(0)
    const out = await PDFDocument.load(await doc.save())
    const marker = out.getPage(0).node.lookup(PDFName.of('Marker'), PDFArray)
    const s = out.context.lookup(marker.get(0), PDFStream)
    const f = out.context.lookup(s.dict.get(PDFName.of('Extra')), PDFDict)
    expect((f.get(PDFName.of('BaseFont')) as PDFName).decodeText()).toBe('Courier')
  })

  it('removes the content of a page that was dropped from the page tree', async () => {
    const bytes = await makePdf([
      { width: 200, height: 200, label: 'DroppedPage' },
      { width: 200, height: 200, label: 'KeptPage' },
    ])
    const doc = await PDFDocument.load(bytes)
    expect(allStreamText(doc)).toContain(hex('DroppedPage'))
    doc.removePage(0)
    expect(allStreamText(doc)).toContain(hex('DroppedPage')) // still in the context
    expect(removeUnreachable(doc)).toBeGreaterThanOrEqual(1)
    const out = await PDFDocument.load(await doc.save())
    expect(allStreamText(out)).not.toContain(hex('DroppedPage'))
    expect(pageTexts(out)[0]).toContain(hex('KeptPage'))
  })

  it('returns 0 for a file with nothing unreachable', async () => {
    const doc = await PDFDocument.create()
    doc.addPage([100, 100])
    expect(removeUnreachable(doc)).toBe(0)
  })
})
