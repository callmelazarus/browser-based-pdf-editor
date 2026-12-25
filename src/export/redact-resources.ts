import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from 'pdf-lib'
import type { PDFContext, PDFDocument, PDFObject, PDFPage } from 'pdf-lib'

/*
 * A redacted page's resources (forms, images, fonts...) can be shared: one Resources dictionary listed
 * by several pages, inherited from the page tree, reused as a form's resources or as the form defaults.
 * Anything still listed there stays reachable, so `removeUnreachable` would keep it even if no other
 * page draws it. These helpers find what the redacted pages' resources held, make every holder of
 * resources that still lists any of it keep only the names its own content uses, and check afterwards
 * that whatever is left is really drawn somewhere else.
 */

/** Resource categories whose entries are named in content streams. */
const NAMED_KINDS = new Set(['XObject', 'Font', 'Pattern', 'Shading', 'ExtGState', 'Properties', 'ColorSpace'])
/** What the form defaults (AcroForm /DR) keep when they list something a redacted page used. */
const DR_KINDS = new Set(['Font', 'Encoding', 'ColorSpace'])

const name = (d: PDFDict, key: string) => {
  const v = d.get(PDFName.of(key))
  return v instanceof PDFName ? v.decodeText() : undefined
}
const isPageTreeNode = (d: PDFDict) => {
  const type = name(d, 'Type')
  return type === 'Page' || type === 'Pages'
}

/** Streams of every indirect object reachable from the given redacted pages' resources. */
export function resourceStreamsOf(doc: PDFDocument, pages: Iterable<PDFPage>): Map<string, PDFRef> {
  const out = new Map<string, PDFRef>()
  for (const page of pages) {
    const res = page.node.Resources()
    if (res) reach(doc.context, res, (ref, obj) => { if (obj instanceof PDFStream) out.set(ref.tag, ref) })
  }
  return out
}

/** Visits every indirect object reachable from `start`, without walking into the page tree. */
function reach(ctx: PDFContext, start: PDFObject, visit: (ref: PDFRef, obj: PDFObject) => void) {
  const seen = new Set<string>()
  const stack: PDFObject[] = [start]
  while (stack.length > 0) {
    const value = stack.pop()!
    if (value instanceof PDFRef) {
      if (seen.has(value.tag)) continue
      seen.add(value.tag)
      const obj = ctx.lookup(value)
      if (!obj) continue
      visit(value, obj)
      stack.push(obj)
    } else if (value instanceof PDFDict) {
      if (!isPageTreeNode(value)) stack.push(...value.values())
    } else if (value instanceof PDFArray) {
      stack.push(...value.asArray())
    } else if (value instanceof PDFStream) {
      stack.push(value.dict)
    }
  }
}

/** Every page has its own Resources, so none is inherited from the page tree any more. */
export function stopInheritingResources(doc: PDFDocument) {
  for (const page of doc.getPages()) {
    const node = page.node
    if (node.has(PDFName.of('Resources'))) continue
    const inherited = node.getInheritableAttribute(PDFName.of('Resources'))
    if (inherited) node.set(PDFName.of('Resources'), inherited)
  }
  const stack: PDFDict[] = [doc.catalog.Pages()]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (name(node, 'Type') !== 'Pages') continue
    node.delete(PDFName.of('Resources'))
    for (const kid of node.lookupMaybe(PDFName.of('Kids'), PDFArray)?.asArray() ?? []) {
      const d = doc.context.lookup(kid)
      if (d instanceof PDFDict) stack.push(d)
    }
  }
}

/**
 * Walks the document from the trailer, treating each holder of resources (a page, a form, a tiling
 * pattern, a Type 3 font) as using only the resource names its content mentions. With `prune`, a
 * holder that lists something from `suspects` gets a new Resources holding only the names it uses
 * (never edited in place: a Resources dictionary may be shared). Without, it only collects what is
 * used. Returns the tags of the indirect objects reached. Throws if it cannot read a content stream
 * it needs to decide.
 */
export function walkUsed(doc: PDFDocument, suspects: Map<string, PDFRef>, prune: boolean): Set<string> {
  const ctx = doc.context
  const pageNumbers = new Map<PDFDict, number>(doc.getPages().map((p, i) => [p.node, i + 1]))
  const memo = new Map<PDFDict, boolean>()
  const listsSuspect = (res: PDFDict) => {
    let hit = memo.get(res)
    if (hit === undefined) {
      hit = false
      reach(ctx, res, (ref) => { if (suspects.has(ref.tag)) hit = true })
      memo.set(res, hit)
    }
    return hit
  }

  const reached = new Set<string>()
  const { Root, Info, Encrypt, ID } = ctx.trailerInfo
  const stack: PDFObject[] = [Root, Info, Encrypt, ID].filter((v): v is PDFObject => v !== undefined)
  while (stack.length > 0) {
    const value = stack.pop()!
    if (value instanceof PDFRef) {
      if (reached.has(value.tag)) continue
      reached.add(value.tag)
      const obj = ctx.lookup(value)
      if (obj) stack.push(obj)
      continue
    }
    if (value instanceof PDFArray) {
      stack.push(...value.asArray())
      continue
    }
    const stream = value instanceof PDFStream ? value : undefined
    const dict = stream ? stream.dict : value instanceof PDFDict ? value : undefined
    if (!dict) continue

    if (name(dict, 'Type') === 'Pages') {
      for (const [k, v] of dict.entries()) if (k.decodeText() !== 'Resources') stack.push(v)
      continue
    }
    const contents = contentStreamsOf(ctx, dict, stream)
    const resKey = contents ? 'Resources' : dict.has(PDFName.of('Fields')) ? 'DR' : undefined
    let res = resKey ? dict.lookupMaybe(PDFName.of(resKey), PDFDict) : undefined
    for (const [k, v] of dict.entries()) if (!res || k.decodeText() !== resKey) stack.push(v)
    if (!res || !resKey) continue
    if (!listsSuspect(res)) {
      stack.push(res)
      continue
    }
    let keep: (kind: string, entry: string) => boolean
    if (contents) {
      const names = namesUsed(contents)
      if (!names) {
        const page = pageNumbers.get(dict)
        throw new Error(`Redaction could not read ${page ? `page ${page}` : 'a drawing another page uses'}, so nothing was exported.`)
      }
      keep = (kind, entry) => !NAMED_KINDS.has(kind) || names.has(entry)
    } else {
      keep = (kind) => DR_KINDS.has(kind)
    }
    if (prune) {
      res = filteredCopy(ctx, res, keep)
      dict.set(PDFName.of(resKey), res)
    }
    stack.push(...filteredValues(ctx, res, keep))
  }
  return reached
}

/** The content streams of a holder of resources, or undefined if `dict` holds none. */
function contentStreamsOf(ctx: PDFContext, dict: PDFDict, stream: PDFStream | undefined): PDFStream[] | undefined {
  const all = (v: PDFObject | undefined): PDFStream[] => {
    const obj = v instanceof PDFRef ? ctx.lookup(v) : v
    if (obj instanceof PDFStream) return [obj]
    if (obj instanceof PDFArray) return obj.asArray().flatMap(all)
    if (obj instanceof PDFDict) return obj.values().flatMap(all)
    return []
  }
  if (name(dict, 'Type') === 'Page') return all(dict.get(PDFName.of('Contents')))
  if (stream && (name(dict, 'Subtype') === 'Form' || dict.has(PDFName.of('PatternType')))) return [stream]
  if (name(dict, 'Subtype') === 'Type3') return all(dict.get(PDFName.of('CharProcs')))
  return undefined
}

const latin1 = new TextDecoder('latin1')

/** Every name token in the streams (a superset of the resource names they use), or null if one cannot be decoded. */
function namesUsed(streams: PDFStream[]): Set<string> | null {
  const names = new Set<string>()
  for (const s of streams) {
    let bytes: Uint8Array
    try {
      bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : s.getContents()
    } catch {
      return null
    }
    for (const m of latin1.decode(bytes).matchAll(/\/([^\s/[\]()<>{}%]*)/g)) {
      names.add(m[1].replace(/#([0-9A-Fa-f]{2})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16))))
    }
  }
  return names
}

function filteredCopy(ctx: PDFContext, res: PDFDict, keep: (kind: string, entry: string) => boolean): PDFDict {
  const out = ctx.obj({})
  for (const [k, v] of res.entries()) {
    const kind = k.decodeText()
    const sub = res.lookupMaybe(k, PDFDict)
    if (sub && (NAMED_KINDS.has(kind) || DR_KINDS.has(kind))) {
      const kept = ctx.obj({})
      for (const [ek, ev] of sub.entries()) if (keep(kind, ek.decodeText())) kept.set(ek, ev)
      if (kept.keys().length > 0) out.set(k, kept)
    } else if (keep(kind, '')) {
      out.set(k, v)
    }
  }
  return out
}

function filteredValues(ctx: PDFContext, res: PDFDict, keep: (kind: string, entry: string) => boolean): PDFObject[] {
  const out: PDFObject[] = []
  for (const [k, v] of res.entries()) {
    const kind = k.decodeText()
    const sub = res.lookupMaybe(k, PDFDict)
    if (sub && (NAMED_KINDS.has(kind) || DR_KINDS.has(kind))) {
      for (const [ek, ev] of sub.entries()) if (keep(kind, ek.decodeText())) out.push(ev)
    } else if (keep(kind, '')) {
      out.push(v)
    }
  }
  return out
}
