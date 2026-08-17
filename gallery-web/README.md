# Gallery Web Loader

A local control panel for loading images into the **HP Prime Gallery** app
(`Gallery.hpappdir`). It does the filesystem work a browser can't: detect the
Gallery project folder, accept uploaded images, and copy images into the app
folder so they show up on the calculator.

> **⚠️ Disclaimer — the Gallery folder must have a Finder color tag.**
> Auto-detection of the *correct* `Gallery.hpappdir` relies on its folder tag
> (`mdfind … kMDItemUserTags`), so an untagged folder is invisible to that lookup.
> Right-click the folder in Finder and pick a color — 🔴 Red, 🟠 Orange, 🟡 Yellow,
> 🟢 Green, 🔵 Blue, 🟣 Purple, or ⚪️ Gray. Untagged, **Send to Calculator** just
> guesses the folder with the most images, which may be the wrong copy.

## Install

From the project root (one time), install the converter's Python deps (PyMuPDF,
Pillow) into `.venv` via uv, and check Node is present:

```bash
make install        # runs `uv sync`
```

The web server itself is zero-dependency Node (18+) — nothing to `npm install`.

## Run

```bash
cd gallery-web
node server.js          # then open http://localhost:4173
```

Or just double-click **`start.command`** in Finder (launches + opens the browser),
or run **`make web`** from the project root.

Change the port with `PORT=5000 node server.js`.

## What the buttons do

- **Auto-Detect Gallery** — scans Documents / Desktop / Downloads for a folder
  containing `Gallery.hpappdir`, `Gallery.hpp`, `Images`, `LICENSE` and
  `README.md`, and shows a validation checklist. Prefers
  `~/Documents/Gallery-main`.
- **Upload Files / Upload Folder** — pick individual **PDF or image** files, or a
  **whole folder** (nested files included). Accepts JPG, PNG, **HEIC/HEIF/AVIF**, TIFF,
  WebP, BMP, GIF. PDFs go to `../pdfs/`, images to `../images/`; other files in a folder
  are skipped. **HEIC/HEIF/AVIF are converted to JPG on upload** so the rest of the
  pipeline stays standard. Shows a live count + a thumbnail per file. Drag-and-drop also works.
- **Deploy → Gallery.hpappdir** — *Place output JPGs* copies every image from
  `../output/` (the converted slides) into the detected app folder.
  `icon.png` is never overwritten or deleted.
- **Convert** — runs `pdf_to_png_pages.py` (`../.venv/bin/python`) to turn the uploaded
  PDFs **and images** into 320×240 JPGs in `../output/`. Standalone images are letterboxed
  on white and named with the same scheme (`pNN_<filename-slug>.jpg`) as PDF pages.
- **Maintenance** (these delete files):
  - *Clean All* — empties `../output/`, `../pdfs/`, `../images/` **and** clears every image from the Gallery (keeps `icon.png` + app files).
  - *Clear Output* — empties only `../output/`.
  - *Clean Gallery* — auto-detects the Gallery folder, then removes every image
    from `Gallery.hpappdir`, keeping `icon.png` and the three app files.
- **Send to Calculator** — detects the HP Connectivity Kit (running?) and an
  HP Prime on USB (via `ioreg`), then runs the manual transfer flow up to the drop:
  - Brings the Kit to the front, opens **Documents**, and types `Gallery.hpappdir`
    in the Finder search bar.
  - Tells you **which folder is the right one** by its Finder **color tag** — the
    correct `Gallery.hpappdir` always has a colored dot. Detected with
    `mdfind … kMDItemUserTags`, and the color (e.g. *Purple*) is shown in the UI.
  - **The final drag is manual.** macOS (this version) blocks *synthetic*
    drag-and-drop entirely — verified: neither `cliclick` nor a CGEvent/Swift drag
    can move even a window, let alone a folder into the Java-based Kit — so you do
    the one-motion drop of the color-dotted folder onto the HP Prime yourself.
- **Calculator Functions** — reference for every Gallery control and its key.

## How it fits the workflow

`pdf_to_png_pages.py` converts a PDF into 320×240 slide JPGs in `output/`.
This loader pushes those into `Gallery.hpappdir`, then drag-drops that folder
onto the HP Prime in the HP Connectivity Kit (see the main Gallery `README.md`).
Full pipeline from the page: **Upload PDFs → Convert → Deploy → Send to Calculator**.

## Endpoints (for reference)

| Method | Route | Purpose |
|--------|-------|---------|
| GET  | `/api/status` | counts + current root |
| GET  | `/api/detect` | scan for Gallery folders |
| POST | `/api/set-root` | `{path}` manually set root |
| POST | `/api/upload` | save a PDF (→ pdfs/) or image (→ images/) · `X-Filename` header |
| GET  | `/api/sources` | list uploaded `{pdfs, images}` |
| POST | `/api/delete-source` | `{name}` delete one uploaded PDF/image |
| POST | `/api/clear-sources` | empty `pdfs/` + `images/` |
| POST | `/api/deploy` | copy `output/` images into `Gallery.hpappdir` |
| POST | `/api/convert` | run `pdf_to_png_pages.py` (pdfs/ + images/ → output) |
| POST | `/api/clean` | empty `output/` + `pdfs/` + `images/` |
| POST | `/api/clear-output` | empty `output/` |
| POST | `/api/clean-gallery` | auto-detect + strip images from the app folder |
| GET  | `/api/calc-status` | Kit installed/running + HP Prime on USB (`ioreg`) |
| POST | `/api/send-to-calc` | open Documents + search; report the color-tagged folder to drag |
