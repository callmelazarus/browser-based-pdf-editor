# Flatten edits on download — design

Date: 2026-12-05 · Size: small change

## Intent

Let the user choose to download a PDF whose edits are baked into the page content, so they are no longer separate annotations. This is an opt-in option. The normal download stays the default and is unchanged.

## Goals

- A "Flatten edits" checkbox beside the Download PDF button. It is unticked by default.
- When it is ticked, Download PDF produces a file with every edit made in this app drawn into the page content. It looks the same as the normal download.

## Non-goals

- Flattening annotations already in the PDF from other apps. They are left exactly as they are.
- Making flattening the default.
- Remembering the checkbox between sessions or files.

## Anti-goals

- A flattened file that looks different from the normal download in any viewer.
- Any change to the normal (unflattened) download, including the reopen-to-edit behaviour from commit 045ca6c.

## Approaches

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Checkbox next to Download PDF | Visible, adds no clicks and needs the smallest UI change. It stays ticked until it is unticked. |
| B | Split button with a "Download flattened PDF" item | Each download is a deliberate choice. Harder to find, and needs a new dropdown component. |
| C | Ask in a dialog on every download | Nothing is missed. Adds a click on every download. |

The user picked A.

## Decisions

- **Not reopenable for editing.** A flattened file carries no hidden edit data (`ANNOT_KEY`). Reopening it in the app shows a plain PDF.
- **Filename** is `<name>-flattened.pdf` instead of `<name>-annotated.pdf`.
- **Only this app's edits are flattened.** Existing annotations in the file are untouched.
- **Same drawing.** Flattening reuses `buildAppearance` from `src/shapes/appearance.ts`, so the baked-in result matches the annotation appearance exactly. This includes opacity and blend mode, which are carried over through the same ExtGState.
- **Same problem reporting.** Text warnings and per-annotation failures are reported in the existing problems list, just as for a normal download.

## Left to the builder

- **The API shape.** For example, an `exportPdf(original, annotations, { flatten: true })` option, or a separate function in `src/export/`.
- **How to draw onto the page.** The suggested way is to register each appearance as a Form XObject in the page's resources and append a content stream that draws it (`q /Name Do Q`). The page's existing content must be isolated (wrapped in `q … Q`) so its leftover graphics state cannot shift the drawing. The appearance bbox is already in page user space, so no extra matrix is needed. This should be checked on rotated and cropped pages.
- **Where the checkbox state lives** (local state in `Editor.tsx` is fine).
- **Tests:** a unit test that a flattened export has no new annotations and does add page content, and an e2e test like `e2e/export.spec.ts` that ticks the box and checks the filename and the output.
