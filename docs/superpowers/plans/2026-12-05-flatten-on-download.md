# Flatten Edits on Download Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An opt-in "Flatten edits" checkbox next to Download PDF. When it is ticked, the download has this app's edits drawn into the page content instead of being written as annotations.

**Architecture:** `exportPdf` takes an options argument. With `flatten: true` it builds the same Form XObject appearance it builds today, but draws it into the page content stream (`q /Name Do Q`) instead of attaching an annotation dictionary. `Editor.tsx` holds the checkbox state, passes it to `exportPdf` and picks the filename.

**Tech Stack:** TypeScript, React, pdf-lib, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-05-flatten-on-download-design.md`

## Global Constraints

- The checkbox is unticked by default. Its label is "Flatten edits". It is not remembered between files or sessions.
- With the checkbox unticked, the output must be unchanged. All existing tests must pass untouched.
- The flattened filename is `<base>-flattened.pdf`, with the same base rules as `annotatedFileName` (a `.pdf` extension is stripped case-insensitively, and an empty base becomes `document`).
- A flattened file contains no `ANNOT_KEY` data and no annotation dictionaries from this app.
- Annotations already in the source PDF are left untouched in both modes.
- Problems (text warnings and per-annotation errors) are reported the same way in both modes.

## Review Focus

1. **A page whose own content leaves the graphics state unbalanced** (for example an unclosed `cm`). The flattened drawing must not be scaled or moved by it, so the existing content must be wrapped in `q … Q` before ours. Pinned in Task 1.
2. **A rotated page.** The baked-in drawing must land in the same place as the annotation would. Pinned in Task 2 (e2e on a page rotated 90).
3. **Highlights.** The multiply blend and opacity must survive flattening. Pinned in Task 1 (the XObject resources still carry `/BM /Multiply`).
4. **A multi-page file with edits on only one page.** Pages with no edits must keep their content untouched. Pinned in Task 1.
5. **Text with characters Helvetica cannot show.** It must still be reported when flattening. Pinned in Task 1.

---

### Task 1: `exportPdf` flatten option

**Files:**
- Modify: `src/export/export-pdf.ts`
- Test: `src/export/export-pdf.test.ts`

**Interfaces:**
- Produces: `export interface ExportOptions { flatten?: boolean }` and `exportPdf(original: Uint8Array, annotations: readonly Annotation[], options?: ExportOptions): Promise<ExportResult>`. The default is `{}`, which behaves exactly as today.

- [ ] **Step 1: Write the failing tests** in a new `describe('exportPdf with flatten', …)` block. Add a local helper `pageContent(bytes, i)` that decodes and joins every content stream of page `i`; use pdf-lib `decodePDFRawStream` for Flate streams.

```ts
it('draws edits into the page and writes no annotations', async () => {
  const src = await makePdf([{ width: 200, height: 200 }])
  const { bytes, problems } = await exportPdf(src, [{ ...base, id: 'r', type: 'rectangle', strokeWidth: 2, rect }], { flatten: true })
  expect(problems).toEqual([])
  expect((await readAnnots(bytes)).dicts).toEqual([])
  expect(await pageContent(bytes, 0)).toMatch(/\/\S+ Do/)
  expect(new TextDecoder('latin1').decode(bytes)).not.toContain(ANNOT_KEY) // import ANNOT_KEY from './annot-data'
})

it('keeps the highlight multiply blend in the drawn XObject', async () => {
  // flatten a highlight; look up the page /Resources /XObject entry, then its /Resources /ExtGState /GS0 /BM
  // expect it to be the name Multiply
})

it('isolates the page’s own graphics state from the flattened drawing', async () => {
  // build the source with pdf-lib: one page, pushOperators(concatTransformationMatrix(2, 0, 0, 2, 0, 0)) with no q/Q
  // flatten one rectangle; the joined content must start with 'q' and have a 'Q' after the '2 0 0 2 0 0 cm' and before the 'Do'
})

it('leaves annotations already in the file and pages without edits untouched', async () => {
  // a 2-page source; first run a normal exportPdf to put one foreign Square on page 0 (its NM is 'old'),
  // then strip nothing: flatten a rectangle on page 0 of that output
  // expect page 0 to still have exactly the 'old' annotation, and page 1's joined content to equal the source's
})

it('still reports text Helvetica cannot show', async () => {
  // flatten { ...base, id: 't', type: 'text', rect, text: 'Hi 😀', fontSize: 12 }
  // expect(problems.map(p => p.severity)).toContain('warning'), and the message contains '😀'
})
```

Note on the "foreign" annotation test: the normal export output contains `ANNOT_KEY` data. That's fine here because `exportPdf` never strips existing annotations. The assertion is only that the existing entry is kept and no new entry is added.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run src/export/export-pdf.test.ts`
Expected: the new tests fail, because annotations are still written and the content has no `Do`. The existing tests pass.

- [ ] **Step 3: Implement.** In `src/export/export-pdf.ts`:
  - Move the XObject construction out of `addAnnotation` into `appearanceXObject(doc, a, getFontRef): PDFRef`. Both modes use it.
  - Add `flattenAnnotation(doc, page, a, getFontRef)`. It registers the XObject with `page.node.newXObject('Flat', ref)`, which returns a unique name. It then draws it with `page.pushOperators(pushGraphicsState(), drawObject(name), popGraphicsState())`, using operators imported from `pdf-lib`.
  - Before the first flattened drawing on a page, wrap that page's existing content once in `q … Q`. Track this in a `Set<PDFPage>`, like `ownAnnots`. Use `page.node.wrapContentStreams(startRef, endRef)`, where the start stream is `q` and the end stream is `Q`. First check whether pdf-lib's `pushOperators` already does this for loaded pages. If it does, skip the manual wrap, but the Step 1 test must still pass.
  - In the main loop, `options.flatten` chooses between `flattenAnnotation` and the existing `giveOwnAnnots` plus `addAnnotation` path. Keep `textProblems`, the empty-pen skip and the per-annotation `try/catch` shared by both paths.

- [ ] **Step 4: Run the tests and check they pass.**
Run: `npx vitest run`
Expected: everything passes, including the existing export and import tests.

- [ ] **Step 5: Commit.**
```bash
git add src/export/export-pdf.ts src/export/export-pdf.test.ts
git commit -m "feat(export): option to flatten edits into page content"
```

### Task 2: "Flatten edits" checkbox and filename

**Files:**
- Modify: `src/ui/download.ts`, `src/ui/download.test.ts`, `src/ui/Editor.tsx`, `src/styles.css`
- Create: `e2e/flatten.spec.ts`

**Interfaces:**
- Consumes: `exportPdf(…, { flatten })` from Task 1.
- Produces: `flattenedFileName(name: string): string` in `src/ui/download.ts`. Test ids are `flatten-checkbox` (the `<input type="checkbox">`) and the existing `download-button`.

- [ ] **Step 1: Write the failing tests.**

In `src/ui/download.test.ts`:
```ts
describe('flattenedFileName', () => {
  it('adds -flattened before the extension', () => {
    expect(flattenedFileName('report.pdf')).toBe('report-flattened.pdf')
    expect(flattenedFileName('Report.PDF')).toBe('Report-flattened.pdf')
    expect(flattenedFileName('.pdf')).toBe('document-flattened.pdf')
  })
})
```

In `e2e/flatten.spec.ts`, using the `e2e/reopen.spec.ts` helpers:
```ts
test('the checkbox starts unticked and a normal download is unchanged', async ({ page }) => {
  // open, draw a rectangle; expect(flatten-checkbox).not.toBeChecked(); download; filename ends '-annotated.pdf'; Annots has 1 Square
})

for (const rotate of [0, 90] as const) {
  test(`a flattened download bakes the edits in on a page rotated ${rotate}`, async ({ page }) => {
    // open makePdf([{ width: 612, height: 792, rotate }]); filled rectangle (fill-swatch-1e88e5) dragged [60,200]→[260,260]
    // check flatten-checkbox; download; expect(download.suggestedFilename()).toMatch(/-flattened\.pdf$/)
    // reopen the bytes in a new page: annotation-rectangle count 0, storedAnnotations length 0,
    // and pixelAt(again, 0, 160, 230) is NOT white (the fill is painted by the page itself)
  })
}
```
The flattened test needs the download's filename, so either use `page.waitForEvent('download')` inline or widen `downloadAnnotated` to return `{ bytes, filename }`. If you widen it, update its callers.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run src/ui/download.test.ts && npx playwright test e2e/flatten.spec.ts`
Expected: they fail because `flattenedFileName` is not exported and the `flatten-checkbox` test id is not found.

- [ ] **Step 3: Implement.**
  - `flattenedFileName` in `download.ts`. Share the base-name logic with `annotatedFileName` instead of copying it.
  - In `Editor.tsx`, add `const [flatten, setFlatten] = useState(false)`. `handleDownload` passes `{ flatten }` and chooses `flatten ? flattenedFileName : annotatedFileName`. Directly before the Download button, add `<label className="flatten-option"><input type="checkbox" data-testid="flatten-checkbox" checked={flatten} disabled={exporting} onChange={(e) => setFlatten(e.target.checked)} /> Flatten edits</label>`.
  - In `styles.css`, add `.flatten-option { display: flex; align-items: center; gap: 4px; }`.

- [ ] **Step 4: Run all the tests and check they pass.**
Run: `npm test && npx playwright test && npm run build`
Expected: everything passes and the build succeeds.

- [ ] **Step 5: Commit.**
```bash
git add src/ui/download.ts src/ui/download.test.ts src/ui/Editor.tsx src/styles.css e2e/flatten.spec.ts e2e/helpers.ts
git commit -m "feat(ui): Flatten edits checkbox for downloads"
```
