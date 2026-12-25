import { PDFArray, PDFDict, PDFRef, PDFStream } from 'pdf-lib'
import type { PDFDocument, PDFObject } from 'pdf-lib'

/**
 * Deletes every indirect object that cannot be reached from the trailer
 * (Root, Info, Encrypt, ID), so content that was replaced or dropped does not
 * linger in the saved file. Returns how many objects were deleted.
 * Iterative on purpose: real files can nest deeply.
 */
export function removeUnreachable(doc: PDFDocument): number {
  const { context } = doc
  const { Root, Info, Encrypt, ID } = context.trailerInfo
  const stack: PDFObject[] = []
  for (const entry of [Root, Info, Encrypt, ID]) if (entry) stack.push(entry)

  const seen = new Set<string>()
  while (stack.length > 0) {
    const value = stack.pop()!
    if (value instanceof PDFRef) {
      if (seen.has(value.tag)) continue
      seen.add(value.tag)
      const target = context.lookup(value)
      if (target) stack.push(target)
    } else if (value instanceof PDFDict) {
      for (const v of value.values()) stack.push(v)
    } else if (value instanceof PDFArray) {
      for (const item of value.asArray()) stack.push(item)
    } else if (value instanceof PDFStream) {
      stack.push(value.dict)
    }
  }

  let removed = 0
  for (const [ref] of context.enumerateIndirectObjects()) {
    if (!seen.has(ref.tag)) {
      context.delete(ref)
      removed++
    }
  }
  return removed
}
