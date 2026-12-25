import {
  PDFArray, PDFDocument, PDFHexString, PDFName, PDFPage, PDFRef, PDFString, StandardFonts,
  drawObject, popGraphicsState, pushGraphicsState,
} from 'pdf-lib'
import { PROTECTED_MESSAGE } from '../protected-message'
import { applyMatrix, screenFrame } from '../coords/frame'
import type { Annotation, DrawnAnnotation } from '../model/types'
import { ANNOT_KEY, encodeAnnotation } from './annot-data'
import { buildAppearance, type Appearance } from '../shapes/appearance'
import { loadHelvetica } from '../text/helvetica'
import { layoutTextBox } from '../text/layout'
import { findUnsupportedChars, sanitizeText } from '../text/winansi'

export interface ExportProblem {
  annotationId: string
  /** zero-based page index */
  page: number
  severity: 'warning' | 'error'
  message: string
}

export interface ExportOptions {
  /** Draw the annotations into the page content instead of writing annotation objects. */
  flatten?: boolean
}

export interface ExportResult {
  bytes: Uint8Array
  problems: ExportProblem[]
}

const SUBTYPES = {
  highlight: 'Highlight', rectangle: 'Square',
  ellipse: 'Circle', line: 'Line', arrow: 'Line', pen: 'Ink', text: 'FreeText',
} as const

/** Never mutates `original`. Per-annotation failures are reported in `problems`; the rest are still written. */
export async function exportPdf(
  original: Uint8Array,
  edits: readonly Annotation[],
  options: ExportOptions = {},
): Promise<ExportResult> {
  const annotations = edits.filter((a): a is DrawnAnnotation => a.type !== 'redact')
  if (annotations.length !== edits.length) {
    throw new Error('Redaction boxes need page pictures before they can be exported.')
  }
  await loadHelvetica()
  let doc: PDFDocument
  try {
    doc = await PDFDocument.load(original)
  } catch (e) {
    // pdf-lib is compiled to ES5, so its error classes do not survive instanceof.
    if (e instanceof Error && /encrypted/i.test(e.message)) throw new Error(PROTECTED_MESSAGE)
    throw e
  }
  const pages = doc.getPages()
  const problems: ExportProblem[] = []
  const ownAnnots = new Set<PDFPage>()
  const ownContents = new Set<PDFPage>()
  const font = annotations.some((a) => a.type === 'text') ? await doc.embedFont(StandardFonts.Helvetica) : null
  const getFontRef = (): PDFRef => {
    if (!font) throw new Error('Helvetica was not embedded')
    return font.ref
  }

  for (const ann of annotations) {
    try {
      const page = pages[ann.page]
      if (!page) throw new Error(`Page ${ann.page + 1} does not exist in this document.`)
      // A pen stroke with no points has nothing to draw; writing it would leave a degenerate annotation.
      if (ann.type === 'pen' && ann.points.length === 0) continue
      problems.push(...textProblems(ann))
      if (options.flatten) {
        if (!ownContents.has(page)) {
          giveOwnContents(doc, page)
          ownContents.add(page)
        }
        flattenAnnotation(page, appearanceXObject(doc, buildAppearance(ann), getFontRef))
        continue
      }
      if (!ownAnnots.has(page)) {
        giveOwnAnnots(doc, page)
        ownAnnots.add(page)
      }
      addAnnotation(doc, page, ann, getFontRef)
    } catch (e) {
      problems.push({
        annotationId: ann.id, page: ann.page, severity: 'error',
        message: e instanceof Error ? e.message : 'Could not be exported.',
      })
    }
  }
  return { bytes: await doc.save(), problems }
}

function textProblems(a: DrawnAnnotation): ExportProblem[] {
  if (a.type !== 'text') return []
  const out: ExportProblem[] = []
  const bad = findUnsupportedChars(a.text)
  if (bad.length) {
    out.push({
      annotationId: a.id, page: a.page, severity: 'warning',
      message: `Characters Helvetica cannot show were replaced with "?": ${bad.join(' ')}`,
    })
  }
  if (a.text.includes('\t')) {
    out.push({ annotationId: a.id, page: a.page, severity: 'warning', message: 'Tab characters were replaced with spaces.' })
  }
  const f = screenFrame(a.rect, a.pageRotation)
  if (layoutTextBox(a.text, a.fontSize, f.width, f.height).overflows) {
    out.push({ annotationId: a.id, page: a.page, severity: 'warning', message: 'Text does not fit in its box and is clipped.' })
  }
  return out
}

/**
 * Pages may share one indirect /Annots array; appending to it would put our annotation on every
 * page that shares it. Give the page its own array holding copies of the existing entries.
 */
function giveOwnAnnots(doc: PDFDocument, page: PDFPage) {
  const cur = page.node.Annots()
  page.node.set(PDFName.of('Annots'), doc.context.obj(cur ? cur.asArray().slice() : []))
}

/** Pages may share one indirect /Contents array; drawing into it would draw on every page that shares it. */
function giveOwnContents(doc: PDFDocument, page: PDFPage) {
  const cur = page.node.Contents()
  if (cur instanceof PDFArray) page.node.set(PDFName.of('Contents'), doc.context.obj(cur.asArray().slice()))
}

/** The annotation's appearance as a Form XObject, in page user space. */
function appearanceXObject(doc: PDFDocument, ap: Appearance, getFontRef: () => PDFRef): PDFRef {
  const ctx = doc.context

  const gs: Record<string, string | number> = { Type: 'ExtGState', CA: ap.opacity, ca: ap.opacity }
  if (ap.blendMultiply) gs.BM = 'Multiply'
  const resourceDict = ctx.obj({ ExtGState: { GS0: gs } })
  if (ap.usesFont) resourceDict.set(PDFName.of('Font'), ctx.obj({ F1: getFontRef() }))
  const resources = resourceDict
  const stream = ctx.stream(ap.content, { Type: 'XObject', Subtype: 'Form', BBox: ap.bbox, Resources: resources })
  return ctx.register(stream)
}

/**
 * Draws the appearance into the page content. pdf-lib wraps a loaded page's existing content in
 * q/Q the first time the page is changed, so graphics state the page leaves behind cannot move it.
 */
function flattenAnnotation(page: PDFPage, xobject: PDFRef) {
  const name = page.node.newXObject('Flat', xobject)
  page.pushOperators(pushGraphicsState(), drawObject(name), popGraphicsState())
}

function addAnnotation(doc: PDFDocument, page: PDFPage, a: DrawnAnnotation, getFontRef: () => PDFRef) {
  const ctx = doc.context
  const ap = buildAppearance(a)
  const apRef = appearanceXObject(doc, ap, getFontRef)

  const dict = ctx.obj({
    Type: 'Annot',
    Subtype: SUBTYPES[a.type],
    Rect: ap.bbox,
    F: 4,
    NM: PDFString.of(a.id),
    CA: a.opacity,
    AP: { N: apRef },
    ...typeFields(a),
  })
  dict.set(PDFName.of(ANNOT_KEY), PDFHexString.fromText(encodeAnnotation(a)))
  page.node.addAnnot(ctx.register(dict))
}

function typeFields(a: DrawnAnnotation): Record<string, unknown> {
  const color = [a.color.r, a.color.g, a.color.b]
  switch (a.type) {
    case 'highlight': {
      // Top-left, top-right, bottom-left, bottom-right as seen on screen (the order Acrobat and
      // Preview expect), mapped to user space so rotated pages agree with the appearance stream.
      const f = screenFrame(a.rect, a.pageRotation)
      const corners = [{ x: 0, y: f.height }, { x: f.width, y: f.height }, { x: 0, y: 0 }, { x: f.width, y: 0 }]
      return { C: color, QuadPoints: corners.flatMap((c) => { const p = applyMatrix(f.matrix, c); return [p.x, p.y] }) }
    }
    case 'rectangle':
    case 'ellipse':
      return {
        C: color, BS: { W: a.strokeWidth, S: 'S' },
        ...(a.fill ? { IC: [a.fill.r, a.fill.g, a.fill.b] } : {}),
      }
    case 'line':
    case 'arrow':
      return {
        C: color,
        L: [a.from.x, a.from.y, a.to.x, a.to.y],
        LE: ['None', a.type === 'arrow' ? 'OpenArrow' : 'None'],
        BS: { W: a.strokeWidth, S: 'S' },
      }
    case 'pen':
      return { C: color, InkList: [a.points.flatMap((p) => [p.x, p.y])], BS: { W: a.strokeWidth, S: 'S' } }
    case 'text':
      // No /C: in FreeText it means background fill, and we do not want a fill.
      return {
        Contents: PDFHexString.fromText(sanitizeText(a.text)),
        DA: PDFString.of(`/Helv ${a.fontSize} Tf ${a.color.r} ${a.color.g} ${a.color.b} rg`),
        Q: 0,
      }
  }
}
