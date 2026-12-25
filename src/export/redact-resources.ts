import { PDFArray, PDFDict, PDFName, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from 'pdf-lib'
import type { PDFContext, PDFDocument, PDFObject, PDFPage } from 'pdf-lib'

/*
 * A redacted page's resources (forms, images, fonts...) can be shared: one Resources dictionary listed
 * by several pages, inherited from the page tree, reused as a form's resources or as the form defaults.
 * Anything still listed there stays reachable, so `removeUnreachable` would keep it even if no other
 * page draws it. These helpers find what the redacted pages' resources held, remove from every other
 * holder of resources the entries that reach it and that the holder cannot be using, and check
 * afterwards that whatever is left is drawn somewhere else.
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

/**
 * Font programs and their maps, and ICC colour profiles: glyph and colour data, not page text. A font
 * shared with other pages is normal, so they are not treated as something a redacted page held.
 */
const GLYPH_KEYS = new Set(['FontFile', 'FontFile2', 'FontFile3', 'ToUnicode', 'CIDSet', 'CIDToGIDMap'])

/**
 * What the redacted pages' resources held: `streams`, every stream they reach except font programs and
 * colour profiles; `properties`, every marked-content /Properties dictionary they reach (its entries
 * can carry text such as /ActualText without any stream).
 */
export interface Suspects { streams: Map<string, PDFRef>; properties: Set<PDFDict> }

export function suspectsOf(doc: PDFDocument, pages: Iterable<PDFPage>): Suspects {
  const ctx = doc.context
  const streams = new Map<string, PDFRef>()
  const properties = new Set<PDFDict>()
  const noteProperties = (d: PDFDict) => {
    const p = d.get(PDFName.of('Properties'))
    const dict = p === undefined ? undefined : ctx.lookup(p)
    if (dict instanceof PDFDict) properties.add(dict)
  }
  for (const page of pages) {
    const res = page.node.Resources()
    if (!res) continue
    noteProperties(res)
    reach(ctx, res, (ref, obj) => { if (obj instanceof PDFStream) streams.set(ref.tag, ref) }, noteProperties)
  }
  return { streams, properties }
}

/**
 * Visits every indirect object reachable from `start`, without walking into the page tree, font
 * programs or ICC profiles.
 */
function reach(
  ctx: PDFContext, start: PDFObject, visit: (ref: PDFRef, obj: PDFObject) => void, onDict?: (d: PDFDict) => void,
) {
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
      if (isPageTreeNode(value)) continue
      onDict?.(value)
      for (const [k, v] of value.entries()) if (!GLYPH_KEYS.has(k.decodeText())) stack.push(v)
    } else if (value instanceof PDFArray) {
      const items = value.asArray()
      const first = items[0]
      if (!(first instanceof PDFName && first.decodeText() === 'ICCBased')) stack.push(...items)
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
 * Walks the document from the trailer. In each holder of resources (a page, a form, a tiling pattern,
 * a Type 3 font) a resource entry counts as unused only if all of these hold: it reaches something in
 * `suspects`, its name is not mentioned in the holder's content nor in the content of a form, pattern
 * or Type 3 font it draws that has no resources of its own (those use the holder's), and it is not a
 * Default* colour space (used without being named). In a holder whose /Properties dictionary the
 * redacted pages also list, a Properties entry is kept only if the holder names it, since its text
 * (/ActualText...) is not in a stream. Everything else is followed. With `prune`, a
 * holder with unused entries gets a new Resources without them (never edited in place: a Resources
 * dictionary may be shared). Returns the tags of the indirect objects reached. Throws if it cannot
 * read a content stream it needs to decide.
 */
export function walkUsed(doc: PDFDocument, suspects: Suspects, prune: boolean): Set<string> {
  const ctx = doc.context
  const pageNumbers = new Map<PDFDict, number>(doc.getPages().map((p, i) => [p.node, i + 1]))
  const memo = new Map<PDFObject, boolean>()
  const reachesSuspect = (value: PDFObject) => {
    let hit = memo.get(value)
    if (hit === undefined) {
      hit = false
      reach(ctx, value, (ref) => { if (suspects.streams.has(ref.tag)) hit = true })
      memo.set(value, hit)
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
    const props = res.get(PDFName.of('Properties'))
    const sharedProperties = props !== undefined && suspects.properties.has(ctx.lookup(props) as PDFDict)
    if (!reachesSuspect(res) && !sharedProperties) {
      stack.push(res)
      continue
    }
    let keep: Keep
    if (contents) {
      const names = namesWithInheritors(ctx, contents, res)
      if (!names) {
        const page = pageNumbers.get(dict)
        throw new Error(`Redaction could not read ${page ? `page ${page}` : 'a drawing another page uses'}, so nothing was exported.`)
      }
      keep = (kind, entry, value) => {
        // Marked-content properties the redacted pages also list: keep only those this holder names.
        if (kind === 'Properties' && sharedProperties) return names.has(entry)
        return !reachesSuspect(value) || names.has(entry) || (kind === 'ColorSpace' && entry.startsWith('Default'))
      }
    } else {
      keep = (kind, _entry, value) => !reachesSuspect(value) || DR_KINDS.has(kind)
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

/** Kinds of resource whose entries can be drawings that use the resources of whatever draws them. */
const DRAWING_KINDS = ['XObject', 'Pattern', 'Font']

/**
 * Names the holder's content mentions, plus those mentioned by each form, pattern or Type 3 font it
 * draws that has no Resources of its own (it uses the holder's), and so on down. Null if a stream
 * cannot be decoded.
 */
function namesWithInheritors(ctx: PDFContext, contents: PDFStream[], res: PDFDict): Set<string> | null {
  const names = namesUsed(contents)
  if (!names) return null
  const done = new Set<PDFDict>()
  let grew = true
  while (grew) {
    grew = false
    for (const kind of DRAWING_KINDS) {
      const sub = res.lookupMaybe(PDFName.of(kind), PDFDict)
      for (const [k, v] of sub?.entries() ?? []) {
        if (!names.has(k.decodeText())) continue
        const child = ctx.lookup(v)
        const stream = child instanceof PDFStream ? child : undefined
        const dict = stream ? stream.dict : child instanceof PDFDict ? child : undefined
        if (!dict || done.has(dict) || dict.has(PDFName.of('Resources'))) continue
        done.add(dict)
        const streams = contentStreamsOf(ctx, dict, stream)
        if (!streams) continue
        const more = namesUsed(streams)
        if (!more) return null
        for (const n of more) {
          if (!names.has(n)) {
            names.add(n)
            grew = true
          }
        }
      }
    }
  }
  return names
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

type Keep = (kind: string, entry: string, value: PDFObject) => boolean

function filteredCopy(ctx: PDFContext, res: PDFDict, keep: Keep): PDFDict {
  const out = ctx.obj({})
  for (const [k, v] of res.entries()) {
    const kind = k.decodeText()
    const sub = res.lookupMaybe(k, PDFDict)
    if (sub && (NAMED_KINDS.has(kind) || DR_KINDS.has(kind))) {
      const kept = ctx.obj({})
      for (const [ek, ev] of sub.entries()) if (keep(kind, ek.decodeText(), ev)) kept.set(ek, ev)
      if (kept.keys().length > 0) out.set(k, kept)
    } else if (keep(kind, '', v)) {
      out.set(k, v)
    }
  }
  return out
}

function filteredValues(ctx: PDFContext, res: PDFDict, keep: Keep): PDFObject[] {
  const out: PDFObject[] = []
  for (const [k, v] of res.entries()) {
    const kind = k.decodeText()
    const sub = res.lookupMaybe(k, PDFDict)
    if (sub && (NAMED_KINDS.has(kind) || DR_KINDS.has(kind))) {
      for (const [ek, ev] of sub.entries()) if (keep(kind, ek.decodeText(), ev)) out.push(ev)
    } else if (keep(kind, '', v)) {
      out.push(v)
    }
  }
  return out
}
