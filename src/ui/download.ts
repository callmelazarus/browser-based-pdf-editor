function withSuffix(name: string, suffix: string): string {
  const base = name.replace(/\.pdf$/i, '')
  return `${base || 'document'}-${suffix}.pdf`
}

export const annotatedFileName = (name: string): string => withSuffix(name, 'annotated')
export const flattenedFileName = (name: string): string => withSuffix(name, 'flattened')

export function downloadBytes(bytes: Uint8Array, filename: string): void {
  const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: 'application/pdf' }))
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}
