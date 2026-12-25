# Redaction — design

Date: 2026-12-24 · Size: project

## Intent and why

A white or black rectangle only paints over what is behind it. The text underneath is still in the PDF, so anyone can select it and copy it. People who use the box to hide private information need the hidden content to be gone from the downloaded file, not just covered.

This adds a **Redact** tool. When you download, every page that has a redaction box is replaced by a picture of itself, with the boxes painted solid into the picture. Nothing behind a box survives anywhere in the file.

## Goals

- A **Redact** tool in the toolbar, with its own icon and its own toolbar group. You drag a box on a page. The box is moved, resized, deleted and undone like any other edit.
- A box's colour is black (default) or white, chosen in the properties panel.
- On download, each page with at least one box becomes a picture of that page, with every box painted solid onto it. Pages with no box are left exactly as they are.
- On a redacted page, the page's own content is removed from the file entirely. That includes annotations from other apps, which are drawn into the picture first and then deleted.
- This app's own edits on a redacted page are added on top of the picture afterwards, so they are still annotations, still reopenable and still flattenable. A highlight or text box over a redacted page works normally.
- Before downloading, if any redaction boxes exist, the app asks for confirmation and says the covered content will be permanently removed from the downloaded file.

## Non-goals

- Keeping the redacted page's text selectable. That was option B in the discussion, which was rejected as too easy to get silently wrong.
- Recovering or editing a redaction after download. The redacted page is a picture and the file keeps no copy of what was under the box. Redaction boxes are not saved as annotations, so reopening the downloaded file shows no boxes.
- Removing document-level information that is not part of a redacted page: bookmarks and outline titles, document metadata (title, author, XMP), embedded file attachments, and page labels. These are out of scope for this version and the README must say so.

## Anti-goals

- **Failing open.** If the picture of a page cannot be made, the download must stop with an error banner. It must never produce a file in which a box is only a painted rectangle over live text.
- **Leaking through the file structure.** A page can look clean while its old text is still in the file bytes (an unreferenced content stream, a form-field value, a page thumbnail, the text of a deleted annotation). That counts as a failure even though the page looks right.
- **A redacted page that looks different from the editor** beyond the boxes themselves: a shifted, scaled or rotated page, or a lost crop.

## Constraints

- **Existing behaviour is unchanged** for any file with no redaction boxes. The normal and flattened downloads must be byte-for-byte equivalent in behaviour to today.
- `exportPdf` stays free of canvas and browser code, so it can still be unit tested in Node. The picture of each page is made by new browser-side code and passed in as bytes.
- A redaction is always made from the original upload bytes, never from an earlier export, as the existing download does.
- Password-protected files keep their existing "protected" refusal.

## Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Replace each redacted page with a picture of the page, boxes painted in | Nothing hidden can survive, and it works on any PDF, including scans. The page's text becomes unselectable, and file size and softness depend on picture quality. |
| B | Cut the hidden text and graphics out of the page's own drawing instructions | The rest of the page stays selectable and crisp. It is easy to miss text hidden in a font, an image or nested content, and the failure would be silent. |

| | UI | Trade-off |
|---|---|---|
| **1 (chosen)** | A separate Redact tool | Clearly different from a normal rectangle. It is irreversible, so it gets its own tool. |
| 2 | A "Redact" switch on the filled rectangle | Less new UI, but an identical-looking box that does or does not delete is exactly the mistake that prompted this. |

The user chose A and 1.

## Decisions

- **New edit type `redact`**, a rectangle in page user space with a colour of black or white. It is created and edited like the other rectangle edits (drawn by dragging, then selectable, movable and resizable). In the editor it appears as a dashed outline with a light translucent fill, so the content underneath stays visible while editing. The `redact` type is never written into the downloaded file as an annotation and never serialised into the reopen data.
- **Picture of the page.** The page is drawn with pdf.js from the original bytes, with annotations drawn in, in the page's own coordinate space and **unrotated**: the page's `/Rotate` is kept on the output page, so the picture is placed in user space and this app's other edits remain correctly placed. The picture covers the page's visible area, which is the crop box inside the media box.
- **Resolution.** About 3 pixels per point (roughly 216 dpi), lowered when needed to stay inside the existing `MAX_CANVAS_PIXELS` limit. The format is PNG, which is lossless and keeps text sharp. This is the builder's call to revisit if file size is a problem.
- **What is removed from a redacted page.** The page's content streams, all of its annotations (including their appearance streams and contents), its thumbnail if it has one, and any form fields whose widgets sit on the page, together with their values. The output is checked after saving: objects that are no longer reachable from the document must not remain in the written file.
- **Order of work on download.** (1) Confirm with the user. (2) Make a picture for each page that has a box. (3) Build the file from the original bytes: replace those pages, remove everything listed above, remove unreachable objects. (4) Add this app's own edits, flattened or not as today.
- **Failure handling.** An error in any step shows the existing export error banner and downloads nothing.
- **Flatten.** Ticking "Flatten edits" has no effect on redaction. Redaction always replaces the page.
- **README** gets a short section stating what redaction does and what it does not remove.

## Left to the builder

- The exact toolbar icon and the label of the confirmation message, within what is described above.
- The shape of the new `exportPdf` option (for example a map from page index to picture bytes) and the name of the new browser-side module that makes the pictures.
- How to find reachable objects and remove the rest.
- The exact pdf.js calls for an unrotated picture, checked on pages rotated 90 and with a crop box.
- Tests. The review focus areas below must each have a test:
  - On a redacted page, the original text is not anywhere in the output bytes, and pdf.js finds no text on it.
  - Rotated and cropped pages.
  - Boxes across several pages, and several boxes on one page.
  - A box that runs off the edge of the page, and a zero-size box.
  - A failed picture makes the download stop.
  - The box on white and on black.
  - This app's own edits still reopen on a redacted page.
  - The normal download of a file with no boxes is unchanged.
