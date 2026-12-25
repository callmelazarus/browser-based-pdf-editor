import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFNumber, PDFPage, PDFRef, PDFString, StandardFonts,
  drawObject, popGraphicsState, pushGraphicsState,
} from 'pdf-lib'
import type { PDFObject } from 'pdf-lib'
import { PROTECTED_MESSAGE } from '../protected-message'
import { applyMatrix, screenFrame } from '../coords/frame'
import type { Annotation, DrawnAnnotation, PageImage } from '../model/types'
import { ANNOT_KEY, encodeAnnotation } from './annot-data'
import { removeUnreachable } from './prune'
import { stopInheritingResources, suspectsOf, walkUsed } from './redact-resources'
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
  /**
   * Pages to redact, by zero-based index: each is rebuilt from its picture and everything it held is
   * removed from the file. Every page with a `redact` edit must have an entry.
   */
  redactedPages?: ReadonlyMap<number, PageImage>
  /**
   * How many pages the viewer (pdf.js) shows. Required with `redactedPages`: redaction refuses to run
   * unless pdf-lib sees exactly the same pages, so page indexes mean the same page in both.
   */
  expectedPageCount?: number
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
  const redactedPages = options.redactedPages ?? new Map<number, PageImage>()
  for (const a of edits) {
    if (a.type === 'redact' && !redactedPages.has(a.page)) throw new Error(`Redaction needs a picture of page ${a.page + 1}.`)
  }
  if (redactedPages.size > 0 && options.expectedPageCount === undefined) {
    throw new Error('Redaction needs the number of pages the viewer shows.')
  }
  // Redaction boxes are already painted into their page pictures; they are never written as annotations.
  const annotations = edits.filter((a): a is DrawnAnnotation => a.type !== 'redact')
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
  if (redactedPages.size > 0) await redact(doc, pages, redactedPages, options.expectedPageCount!)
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

/** The only keys a redacted page keeps, besides its new Resources and Contents. */
const KEPT_PAGE_KEYS = new Set([
  'Type', 'Parent', 'MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox', 'Rotate', 'UserUnit',
])

/**
 * Rebuilds each page from its picture, drops everything else the page held (content, annotations,
 * form fields, thumbnail, metadata...) and deletes what nothing references any more, so the covered
 * content is nowhere in the saved file. Shared objects are never changed: the page gets new entries,
 * and anything another page still uses stays reachable and is kept.
 */
async function redact(
  doc: PDFDocument, pages: PDFPage[], redactedPages: ReadonlyMap<number, PageImage>, expectedPageCount: number,
) {
  const ctx = doc.context
  if (!pagesMatchViewer(doc, pages, expectedPageCount)) {
    throw new Error('Redaction stopped: the pages of this PDF could not be matched safely, so nothing was exported.')
  }
  const redacted = new Set<PDFPage>()
  for (const [index, { view }] of redactedPages) {
    const page = pages[index]
    if (!page) throw new Error(`Page ${index + 1} does not exist in this document.`)
    const [x0, y0, x1, y1] = view
    if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) {
      throw new Error(`The picture of page ${index + 1} has no visible area.`)
    }
    const visible = visibleBox(page)
    if (view.some((v, i) => Math.abs(v - visible[i]) > VIEW_TOLERANCE)) {
      throw new Error(`The picture of page ${index + 1} does not match the page’s visible area.`)
    }
    redacted.add(page)
  }
  // What the pages' resources reach; another page may list it too, through shared resources.
  const suspects = suspectsOf(doc, redacted)
  removeFieldsOn(doc, redacted)
  // Tags can hold a page's text (/ActualText, /Alt) and reach its old annotations and streams.
  doc.catalog.delete(PDFName.of('StructTreeRoot'))
  doc.catalog.delete(PDFName.of('MarkInfo'))

  for (const [index, { png, view }] of redactedPages) {
    const [x0, y0, x1, y1] = view
    const image = await doc.embedPng(png)
    const node = pages[index].node
    for (const key of node.keys()) if (!KEPT_PAGE_KEYS.has(key.decodeText())) node.delete(key)
    node.set(PDFName.of('Resources'), ctx.obj({ XObject: { RedactImg: image.ref } }))
    const n = (v: number) => String(Number(v.toFixed(4)))
    const draw = `q ${n(x1 - x0)} 0 0 ${n(y1 - y0)} ${n(x0)} ${n(y0)} cm /RedactImg Do Q`
    node.set(PDFName.of('Contents'), ctx.register(ctx.stream(draw)))
  }
  // Shared resources: whatever still lists something the redacted pages used keeps only what it draws.
  stopInheritingResources(doc)
  walkUsed(doc, suspects, true)
  removeUnreachable(doc)
  // Consistency check: every stream left from the redacted pages' resources must be reached through an
  // entry kept for a stated reason (named in content, Default* colour space, form defaults), with all
  // content that decides it decoded. It only fires if the pruning above missed something.
  const used = walkUsed(doc, suspects, false)
  for (const [tag, ref] of suspects.streams) {
    if (!used.has(tag) && ctx.lookup(ref)) {
      throw new Error('Redaction left content from a redacted page it could not account for, so nothing was exported.')
    }
  }
}

/** How far (in points) a picture's `view` may be from the page's visible box. */
const VIEW_TOLERANCE = 0.5

const numbersOf = (arr: PDFArray | undefined) =>
  arr?.asArray().map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN))

/** The page's visible box as pdf.js computes it: CropBox clipped to MediaBox, or MediaBox if they do not overlap. */
function visibleBox(page: PDFPage): [number, number, number, number] {
  const norm = (b: number[]): [number, number, number, number] =>
    [Math.min(b[0], b[2]), Math.min(b[1], b[3]), Math.max(b[0], b[2]), Math.max(b[1], b[3])]
  const media = norm(numbersOf(page.node.MediaBox())!)
  const cropNumbers = numbersOf(page.node.CropBox())
  if (!cropNumbers || cropNumbers.length !== 4) return media
  const crop = norm(cropNumbers)
  const out: [number, number, number, number] = [
    Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3]),
  ]
  return out[2] > out[0] && out[3] > out[1] ? out : media
}

/**
 * True when the page tree, walked the way pdf.js walks it (a node with /Kids is a branch, any other a
 * page), has exactly `expected` pages, every branch is marked /Pages and every page /Page, and they
 * are the pages pdf-lib lists, in the same order. Otherwise a page index could mean different pages.
 */
function pagesMatchViewer(doc: PDFDocument, pages: PDFPage[], expected: number): boolean {
  const ctx = doc.context
  const typeOf = (d: PDFDict) => {
    const t = d.get(PDFName.of('Type'))
    return t instanceof PDFName ? t.decodeText() : undefined
  }
  const leaves: PDFDict[] = []
  const seen = new Set<PDFDict>()
  const stack: PDFObject[] = [doc.catalog.get(PDFName.of('Pages'))!]
  while (stack.length > 0) {
    const node = ctx.lookup(stack.pop())
    if (!(node instanceof PDFDict) || seen.has(node)) return false
    seen.add(node)
    const kids = node.get(PDFName.of('Kids'))
    if (kids === undefined) {
      if (typeOf(node) !== 'Page') return false
      leaves.push(node)
      continue
    }
    const list = ctx.lookup(kids)
    if (typeOf(node) !== 'Pages' || !(list instanceof PDFArray)) return false
    stack.push(...list.asArray().slice().reverse())
  }
  return leaves.length === expected && leaves.length === pages.length && leaves.every((leaf, i) => leaf === pages[i].node)
}

/**
 * Removes from the form every widget on a redacted page, and every field left with no widget, so
 * their values go with them. A field that still has a widget on another page keeps its value: it is
 * shown there anyway.
 */
function removeFieldsOn(doc: PDFDocument, redacted: Set<PDFPage>) {
  const ctx = doc.context
  const acroForm = doc.catalog.lookupMaybe(PDFName.of('AcroForm'), PDFDict)
  if (!acroForm) return
  // XFA keeps its own copy of the field values; /NeedsRendering (in the catalog) asks viewers to use it.
  doc.catalog.delete(PDFName.of('NeedsRendering'))
  acroForm.delete(PDFName.of('XFA'))
  const fields = acroForm.lookupMaybe(PDFName.of('Fields'), PDFArray)
  if (!fields) return

  const redactedRefs = new Set([...redacted].map((p) => p.ref.tag))
  const onRedacted = new Set<PDFDict>()
  for (const page of redacted) {
    for (const ref of page.node.Annots()?.asArray() ?? []) {
      const annot = ctx.lookup(ref)
      if (annot instanceof PDFDict) onRedacted.add(annot)
    }
  }
  const isOnRedacted = (d: PDFDict) => {
    const p = d.get(PDFName.of('P'))
    return onRedacted.has(d) || (p instanceof PDFRef && redactedRefs.has(p.tag))
  }

  const removed = new Set<PDFDict>()
  const seen = new Set<PDFDict>()
  // Returns false when the node should be removed.
  const prune = (value: unknown): boolean => {
    const node = value instanceof PDFRef ? ctx.lookup(value) : value
    if (!(node instanceof PDFDict) || seen.has(node)) return true
    seen.add(node)
    const kids = node.lookupMaybe(PDFName.of('Kids'), PDFArray)
    let keep: boolean
    if (kids && kids.size() > 0) {
      const left = kids.asArray().filter(prune)
      if (left.length !== kids.size()) node.set(PDFName.of('Kids'), ctx.obj(left))
      keep = left.length > 0
    } else {
      keep = !isOnRedacted(node)
    }
    if (!keep) removed.add(node)
    return keep
  }
  acroForm.set(PDFName.of('Fields'), ctx.obj(fields.asArray().filter(prune)))

  const order = acroForm.lookupMaybe(PDFName.of('CO'), PDFArray)
  if (order) {
    const left = order.asArray().filter((ref) => !removed.has(ctx.lookup(ref) as PDFDict))
    acroForm.set(PDFName.of('CO'), ctx.obj(left))
  }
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
