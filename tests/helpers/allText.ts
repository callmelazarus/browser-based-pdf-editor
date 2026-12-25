import {
  PDFArray, PDFDict, PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFStream, PDFString, decodePDFRawStream,
} from 'pdf-lib'
import type { PDFObject } from 'pdf-lib'

const latin1 = new TextDecoder('latin1')

/** Text shown with hex strings (`<5345...> Tj`), as pdf-lib draws it, decoded so a test can search it. */
function hexStringsIn(text: string): string[] {
  const out: string[] = []
  for (const m of text.matchAll(/<([0-9A-Fa-f\s]+)>/g)) {
    const hex = m[1].replace(/\s/g, '')
    const bytes = new Uint8Array(Math.floor(hex.length / 2))
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    const s = latin1.decode(bytes)
    out.push(s, s.replace(/\0/g, '')) // the second form reads two-byte (UTF-16) text
  }
  return out
}

function streamText(s: PDFStream): string {
  if (s instanceof PDFRawStream) {
    try {
      return latin1.decode(decodePDFRawStream(s).decode())
    } catch {
      return latin1.decode(s.getContents()) // a filter pdf-lib cannot decode (e.g. images): search the raw bytes
    }
  }
  return latin1.decode(s.getContents())
}

/**
 * Every piece of text in the file: decoded stream contents (with hex-drawn text decoded too), the text
 * of every string and name, across every indirect object pdf-lib finds, referenced or not.
 */
export async function allTextOf(bytes: Uint8Array): Promise<string> {
  const doc = await PDFDocument.load(bytes, { updateMetadata: false })
  const out: string[] = []
  const stack: PDFObject[] = doc.context.enumerateIndirectObjects().map(([, obj]) => obj)
  while (stack.length > 0) {
    const value = stack.pop()!
    if (value instanceof PDFString || value instanceof PDFHexString) {
      out.push(value.asString(), value.decodeText())
    } else if (value instanceof PDFName) {
      out.push(value.decodeText())
    } else if (value instanceof PDFDict) {
      stack.push(...value.values())
    } else if (value instanceof PDFArray) {
      stack.push(...value.asArray())
    } else if (value instanceof PDFStream) {
      stack.push(value.dict)
      const text = streamText(value)
      out.push(text, ...hexStringsIn(text))
    }
  }
  return out.join('\n')
}
