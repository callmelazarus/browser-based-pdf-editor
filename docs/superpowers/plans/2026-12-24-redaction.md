# Redaction Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A Redact tool whose boxes, on download, replace each affected page with a picture of that page (boxes painted in) and remove everything the page used to hold from the file.

**Architecture:** A new `redact` edit type lives in the editor store only and is never written into the file. On download the editor makes a PNG per affected page with pdf.js (`PdfPageHandle.rasterize`) and passes those to `exportPdf`, which rebuilds each such page from a whitelist of page keys, drops its annotations and form fields, and removes every object no longer reachable from the document (`removeUnreachable`). Any failure aborts the download.

**Tech Stack:** TypeScript, React, pdf-lib, pdfjs-dist, Vitest, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-24-redaction-design.md`

## Global Constraints

- Branch: do the work on `feat/redaction`, not on `main`. Do not merge before Task 4 is done: Tasks 1 to 3 leave the feature unavailable by design.
- Redaction boxes are black (default, `{ r: 0, g: 0, b: 0 }`) or white (`{ r: 1, g: 1, b: 1 }`), always fully opaque (`opacity: 1`).
- Pages with no redaction box, and any download with no redaction box at all, must behave exactly as today. All existing tests pass unchanged except where a task says otherwise.
- `exportPdf` stays free of canvas and DOM code.
- Redaction output is always built from the original upload bytes (`file.bytes`).
- Picture quality: PNG at 3 pixels per point, lowered by `effectiveRenderScale` so the canvas stays within `MAX_CANVAS_PIXELS`.
- A redacted page keeps only these page keys: `Type`, `Parent`, `MediaBox`, `CropBox`, `BleedBox`, `TrimBox`, `ArtBox`, `Rotate`, `UserUnit`, plus a fresh `Resources` and `Contents`. Every other key is removed.
- Fail closed: if any step of making a redacted file fails, nothing is downloaded and the existing export error banner is shown.
- The confirmation text before download must say the covered content will be **permanently removed** from the downloaded file.

## Review Focus

1. **Text still in the file bytes.** A redacted page's original text, a form-field value, an annotation's text and a page thumbnail must not appear anywhere in the written file, including in objects no page references. Pinned in Task 3.
2. **A rotated or cropped redacted page.** The picture must sit in the same place and orientation as the page, and this app's other edits on that page must still line up. Pinned in Task 4 (e2e on a page rotated 90 and one with a crop box).
3. **A box that can't be turned into a picture.** The download must stop with an error, never produce a file with only a painted box. Pinned in Task 3 (`exportPdf` throws when a page has a box and no picture) and Task 4 (e2e with a forced picture failure).
4. **Boxes on several pages, several on one page, and one that runs off the page edge.** Each affected page gets one picture with every box painted in, and the box is clipped at the page edge. Pinned in Task 4.
5. **Ticking Flatten edits together with a redaction.** Both must work in one download. Pinned in Task 4.

---

### Task 1: The `redact` edit type and the Redact tool

**Files:**
- Modify: `src/model/types.ts`, `src/ui/tools.ts`, `src/ui/style.ts`, `src/ui/color.ts`, `src/ui/AnnotationView.tsx`, `src/ui/icons.tsx`, `src/ui/Toolbar.tsx`, `src/ui/PropertiesPanel.tsx`, `src/ui/Overlay.tsx` (only if the exhaustive checks require it), `src/shapes/appearance.ts`, `src/export/export-pdf.ts`, `src/export/annot-data.ts`
- Test: `src/ui/tools.test.ts`, `src/ui/style.test.ts`, `src/export/export-pdf.test.ts`, `src/export/import-own.test.ts`, `e2e/redact.spec.ts` (create)

**Interfaces:**
- Produces: `export interface RedactAnnotation extends Base { type: 'redact'; rect: Rect }` in `src/model/types.ts`, added to the `Annotation` union. `RectAnnotation` therefore includes it, so selecting, moving and resizing work unchanged.
- Produces: `export type DrawnAnnotation = Exclude<Annotation, RedactAnnotation>` in `src/model/types.ts`. `buildAppearance` takes a `DrawnAnnotation`.
- Produces: `export const REDACT_COLORS: readonly Rgb[]` in `src/ui/color.ts`, the black and the white above, in that order.
- Produces: tool id `redact`, test id `tool-redact`, toolbar group label "Redact".

- [ ] **Step 1: Write the failing tests.**
  - `tools.test.ts`: a drag from (10,10) to (110,60) with the `redact` tool and `DEFAULT_STYLES.redact` produces `{ type: 'redact', rect, color: {r:0,g:0,b:0}, opacity: 1 }` through `draftToAnnotation`, and a drag under `MIN_DRAG_PX` produces `null`.
  - `style.test.ts`: `controlsFor('redact')` has `opacity`, `strokeWidth`, `fontSize` and `fill` all false.
  - `export-pdf.test.ts`: `await expect(exportPdf(src, [redactBox])).rejects.toThrow(/redact/i)` for a source with one page and a `redact` edit. This is the fail-closed placeholder that Task 3 replaces.
  - `import-own.test.ts`: `decodeAnnotation` of `{ v: 1, type: 'redact', color…, rect }` returns `null`, so a redaction can never be re-read from a file.
  - `e2e/redact.spec.ts`: choose `tool-redact`, drag a box, expect one `annotation-redact`; select it and move it (existing select/move gestures); press undo and expect none.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run src/ui src/export && npx playwright test e2e/redact.spec.ts`
Expected: failures for the missing `redact` tool, type and export behaviour.

- [ ] **Step 3: Implement.**
  - `types.ts`: add `RedactAnnotation`, the union member and `DrawnAnnotation`.
  - `tools.ts`: `DEFAULT_STYLES.redact` is black, opacity 1, stroke 0, font size 14, no fill. `draftToAnnotation` handles `redact` in the same branch as the other rectangle drags, creating `{ ...base, type: 'redact', rect }`.
  - `style.ts`: `controlsFor('redact')` is all false; `styleOf` and `stylePatchFor` need no special case beyond the type compiling.
  - `AnnotationView.tsx`: the body draws the rectangle with a dashed outline in the box colour (a visible grey stroke if the colour is white) and a translucent fill of that colour at about 0.35 opacity, so the page stays visible underneath. Add a small "REDACT" label inside the box.
  - `PropertiesPanel.tsx`: add `redact: 'Redact'` to `LABELS`. For `redact`, replace the general swatch list with exactly the two `REDACT_COLORS` swatches (test ids `redact-black` and `redact-white`) and hide the free colour picker.
  - `icons.tsx` and `Toolbar.tsx`: a "Redact" group after "Draw" with one tool, `redact`, with a simple filled-box icon.
  - `appearance.ts`, `annot-data.ts`, `export-pdf.ts`: `buildAppearance` takes `DrawnAnnotation`; the decoder returns `null` for `redact`; at the top of `exportPdf`, throw `new Error('Redaction boxes need page pictures before they can be exported.')` if any `redact` edit is present. Keep the `SUBTYPES` map and `typeFields` typed over `DrawnAnnotation`.

- [ ] **Step 4: Run all tests and check they pass.**
Run: `npx tsc --noEmit && npm test && npx playwright test`
Expected: everything passes.

- [ ] **Step 5: Commit.**
```bash
git add -A src e2e
git commit -m "feat: Redact tool and redact edit type (not yet exportable)"
```

### Task 2: Remove unreachable objects

**Files:**
- Create: `src/export/prune.ts`
- Test: `src/export/prune.test.ts`

**Interfaces:**
- Produces: `removeUnreachable(doc: PDFDocument): number` — deletes from `doc.context` every indirect object that cannot be reached from the trailer (`Root`, `Info`, `Encrypt`, `ID` if it is a ref) by following dictionary values, array items and stream dictionaries, and returns how many it deleted. The traversal must be iterative (no recursion), because real files can be deeply nested.

- [ ] **Step 1: Write the failing tests.**
  - `removes an object nothing points to`: register `doc.context.stream('SECRET')`, save, reload; the stream is in the loaded file, then `removeUnreachable` returns at least 1; after `save`, the raw bytes do not contain `SECRET`.
  - `keeps everything that is reachable`: build a 3-page `makePdf` file with the normal text; run `removeUnreachable` and save; the output loads, has 3 pages, and every page's `Contents` stream decodes to the same text as before.
  - `follows references through arrays, dictionaries and stream dictionaries`: a font referenced only through a page's `Resources` is kept.
  - `removes the content of a page that was dropped from the page tree`: `doc.removePage(0)`, run `removeUnreachable`; the removed page's text is gone from the saved bytes.
  - `returns 0 for a file with nothing unreachable` (a freshly made file).

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run src/export/prune.test.ts`
Expected: FAIL, `removeUnreachable` is not defined.

- [ ] **Step 3: Implement `removeUnreachable`.** A work stack of values starting from the trailer entries and a `Set` of visited ref tags. For a `PDFRef`, mark it and push the object it looks up. For a `PDFDict`, push its values. For a `PDFArray`, push its items. For a `PDFStream`, push its dictionary. Then iterate `doc.context.enumerateIndirectObjects()` and call `doc.context.delete(ref)` for each unvisited ref.

- [ ] **Step 4: Run the tests and check they pass.**
Run: `npx vitest run`
Expected: everything passes.

- [ ] **Step 5: Commit.**
```bash
git add src/export/prune.ts src/export/prune.test.ts
git commit -m "feat(export): remove objects the document no longer reaches"
```

### Task 3: `exportPdf` replaces redacted pages

**Files:**
- Modify: `src/model/types.ts` (add `PageImage`), `src/export/export-pdf.ts`
- Create: `tests/helpers/allText.ts`
- Test: `src/export/export-pdf.test.ts`

**Interfaces:**
- Consumes: `removeUnreachable` from Task 2, `RedactAnnotation` from Task 1.
- Produces: `export interface PageImage { png: Uint8Array; view: [number, number, number, number] }` in `src/model/types.ts` — `view` is the page's visible area `[x0, y0, x1, y1]` in user space.
- Produces: `ExportOptions.redactedPages?: ReadonlyMap<number, PageImage>` (key is the zero-based page index). `exportPdf` throws, before doing anything else, `Error('Redaction needs a picture of page N.')` (N one-based) if a `redact` edit is on a page that has no entry in the map, and ignores `redact` edits otherwise (they are not written as annotations).
- Produces (tests only): `allTextOf(bytes: Uint8Array): Promise<string>` in `tests/helpers/allText.ts` — loads the file with pdf-lib, visits every indirect object, decodes stream contents and the text of every PDF string, and returns it all joined, so a test can assert that a secret is nowhere.

- [ ] **Step 1: Write the failing tests** in a new `describe('exportPdf with redaction', …)`. Use a small PNG fixture made once in the test file (a 2×2 PNG as a `Uint8Array`) and `view: [0, 0, 200, 200]`.
  - `replaces the redacted page and leaves other pages untouched`: a 2-page file with labels `SECRET-ONE` and `PUBLIC-TWO`; redact page 0 with a picture. `allTextOf(output)` does not contain `SECRET-ONE` and does contain `PUBLIC-TWO`; page 1's content decodes exactly as in the source; page 0's resources hold one image and no fonts.
  - `the redacted page keeps its size, rotation and crop`: a page rotated 90 with a crop box keeps `Rotate`, `CropBox` and `MediaBox` after redaction.
  - `drops annotations from other apps on a redacted page, including their text`: add a FreeText annotation `SECRET-NOTE` with `exportPdf` first, then redact that page; `allTextOf` has no `SECRET-NOTE` and the page has no annotations.
  - `drops form fields on a redacted page, including their values`: create a text field with value `SECRET-FORM` using pdf-lib's form API, redact its page; `allTextOf` has no `SECRET-FORM`, and `doc.getForm().getFields()` has no field for it.
  - `drops the page thumbnail`: set a `Thumb` stream containing `SECRET-THUMB` on the page; it is gone after redaction.
  - `keeps this app's own edits on a redacted page`: pass a rectangle edit on the same page; the output page has one `Square` annotation, and in flatten mode has an extra drawn object and no annotation.
  - `throws when a page has a box and no picture`: `await expect(exportPdf(src, [box])).rejects.toThrow(/picture of page 1/)`, replacing the Task 1 placeholder test.
  - `a file with no boxes is unchanged`: `exportPdf` output for existing inputs is identical in annotation structure to before (the existing tests cover this; keep them passing).
  - Also check the raw bytes: `new TextDecoder('latin1').decode(output)` does not contain any `SECRET-` marker, for the test that uses a content stream written without compression.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx vitest run src/export/export-pdf.test.ts`
Expected: the new tests fail.

- [ ] **Step 3: Implement.**
  - At the start of `exportPdf`, after loading, compute the set of page indexes that have a `redact` edit and throw as specified if one is missing from `options.redactedPages`.
  - For each redacted page: `doc.embedPng(png)`; set the page's `Resources` to a new dictionary holding only `XObject: { RedactImg: imageRef }`; set `Contents` to a new stream `q W 0 0 H X Y cm /RedactImg Do Q` where `W`, `H`, `X`, `Y` come from `view`; then delete every other key of the page dictionary that is not in the whitelist in Global Constraints. Before deleting `Annots`, collect the page's widget annotations and remove the matching top-level fields from the `AcroForm` `/Fields` array (following `Parent` up to the field in that array).
  - Run `removeUnreachable(doc)` after all pages are rebuilt and before this app's own edits are added, then add the edits as today.  - The main loop skips `redact` edits.

- [ ] **Step 4: Run all tests and check they pass.**
Run: `npx tsc --noEmit && npm test`
Expected: everything passes.

- [ ] **Step 5: Commit.**
```bash
git add src/model/types.ts src/export/export-pdf.ts src/export/export-pdf.test.ts tests/helpers/allText.ts
git commit -m "feat(export): replace redacted pages with a picture and remove what they held"
```

### Task 4: Pictures of pages, the download flow and the README

**Files:**
- Modify: `src/render/pdf-document.ts`, `src/ui/Editor.tsx`, `README.md`
- Test: `e2e/redact.spec.ts`, `src/render/pdf-document.test.ts` if a pure part can be tested

**Interfaces:**
- Consumes: `PageImage` from Task 3, `ExportOptions.redactedPages`, `REDACT_COLORS` from Task 1.
- Produces: `PdfPageHandle.rasterize(boxes: readonly { rect: Rect; color: Rgb }[]): Promise<PageImage>` — draws the page with pdf.js at `rotation: 0` (the page's own `/Rotate` is not applied), annotations drawn in, at 3 pixels per point lowered by `effectiveRenderScale`; fills each box with its colour (clipped by the canvas); and returns the PNG bytes with `view` set to the page's visible area. It rejects, and never resolves with a blank or partial result, if drawing or PNG encoding fails (for example `toBlob` returning `null`).

- [ ] **Step 1: Write the failing tests** in `e2e/redact.spec.ts`, using `makePdf` with a unique label per page and the helpers in `e2e/helpers.ts`:
  - `redacts one page and leaves the other`: two pages labelled `SECRET-ONE` and `PUBLIC-TWO`, a box over page 0's label. Handle the confirmation dialog with `page.once('dialog', d => d.accept())` and check its message contains "permanently removed". Download. `allTextOf(bytes)` has no `SECRET-ONE`, has `PUBLIC-TWO`. Reopen the file in a new tab: page 0's pixel inside the box is black, and `darkBounds` on page 0 outside the box shows the page picture is not blank. Page 1 is unchanged.
  - `dismissing the confirmation downloads nothing` (reject the dialog; no download event within 1 second and the box is still there).
  - `a white box paints white`.
  - `works on a page rotated 90 and on a page with a crop box`: the box covers the label, the label's text is gone from the output, and the reopened page's visible area matches the original (compare `canvasWidth`).
  - `several boxes on one page and boxes on two pages are all painted`.
  - `a box running off the edge of the page is clipped and does not fail`.
  - `this app's own edits stay editable on a redacted page`: draw a rectangle and a redaction box on one page; download; reopen; the rectangle is selectable (`annotation-rectangle` count is 1), no `annotation-redact`.
  - `ticking Flatten edits as well as redacting works`: filename ends `-flattened.pdf`, text gone, the reopened page has no editable annotations.
  - `a failed picture stops the download and shows the error`: use `page.addInitScript` to make `HTMLCanvasElement.prototype.toBlob` call back with `null` only after the file is open; clicking Download shows `export-error` and no download happens, and the box is still there.
  - `with no boxes, no confirmation dialog appears and the download is unchanged`.

- [ ] **Step 2: Run the tests and check they fail.**
Run: `npx playwright test e2e/redact.spec.ts`
Expected: the new tests fail because Download still throws the Task 1 error.

- [ ] **Step 3: Implement.**
  - `rasterize` in `src/render/pdf-document.ts`: use `page.getViewport({ scale, rotation: 0 })`, a detached canvas, `page.render({ canvas, canvasContext, viewport, annotationMode: pdfjs.AnnotationMode.ENABLE })`, and paint boxes with `viewport.convertToViewportRectangle([x, y, x + width, y + height])`. Encode with `canvas.toBlob(…, 'image/png')`; reject on `null`. The page's `view` comes from `page.view`.
  - `Editor.tsx` `handleDownload`: gather `redact` edits by page. If there are any, call `window.confirm` with the permanent-removal message and return without downloading if declined. Then call `file.doc.pages[i].rasterize(boxes)` for each affected page, one at a time, build the `redactedPages` map and pass it with `{ flatten, redactedPages }` to `exportPdf`. Every failure goes through the existing `catch`, which shows the error banner.
  - README: add a short "Redaction" section: what the tool does (each affected page becomes a picture, its text can no longer be selected, the covered content is removed from the downloaded file, it can't be undone after download), and what it does not remove (document metadata, bookmarks and outline titles, attachments, page labels).

- [ ] **Step 4: Run everything and check it passes.**
Run: `npx tsc --noEmit && npm test && npx playwright test && npm run build`
Expected: all green and the build succeeds.

- [ ] **Step 5: Commit.**
```bash
git add -A src e2e README.md
git commit -m "feat: download redacted pages as pictures with the covered content removed"
```
