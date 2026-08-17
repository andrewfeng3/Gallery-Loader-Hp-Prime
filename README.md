# Gallery Loader for HP Prime

Turn **PDFs and images** into calculator-ready slides and load them onto an
**HP Prime** graphing calculator's [Gallery](https://www.hpcalc.org/) app — without
fighting the file manager.

The project has two parts that work together:

1. **`pdf_to_png_pages.py`** — a Python converter that rasterizes every PDF page (and
   any dropped image) into a crisp **320×240 JPG** sized for the HP Prime screen.
2. **`gallery-web/`** — a tiny, zero-dependency **local web control panel** that drives
   the whole flow from the browser: upload → convert → deploy into `Gallery.hpappdir`
   → hand off to the HP Connectivity Kit.

```
 PDFs / images  ──►  pdf_to_png_pages.py  ──►  output/*.jpg  ──►  Gallery.hpappdir  ──►  HP Prime
   (pdfs/, images/)        320×240 slides         (converted)        (the app folder)     (via Connectivity Kit)
```

---

## Why it exists

The HP Prime's Gallery app shows images stored inside its `Gallery.hpappdir` folder, but
getting nice-looking slides in there is fiddly: pages must be exactly 320×240, named in a
predictable order, copied into the right app folder, and finally **dragged onto the
calculator** in the HP Connectivity Kit. This tool automates everything up to that final
drag (which macOS blocks from being scripted — see [Limitations](#limitations)).

---

## Requirements

- **macOS** (the panel's calculator hand-off uses Finder / `ioreg` / `mdfind`).
- **Python 3.9+** with [PyMuPDF](https://pymupdf.readthedocs.io/),
  [Pillow](https://python-pillow.org/), and [pillow-heif](https://github.com/bigcat88/pillow_heif)
  (for HEIC / HEIF / AVIF) — installed into a local `.venv`.
- **Node 18+** to run the web panel (no `npm install` — it's dependency-free).
- **[uv](https://github.com/astral-sh/uv)** for the one-command Python setup (optional but recommended).
- The **HP Connectivity Kit** in `/Applications` for the final transfer to the calculator.

---

## ⚠️ Disclaimer — tag your `Gallery.hpappdir` with a Finder color

**The Gallery folder must carry a Finder color tag to be auto-detected.** The panel
identifies the *correct* `Gallery.hpappdir` by its colored folder tag — Spotlight is
queried with `mdfind … kMDItemUserTags == "*"`, so an untagged folder is invisible to
that lookup.

Set one in Finder: **right-click `Gallery.hpappdir` → click a color**, or select it and
use **File → Tags…**. Any of the standard colors works:

> 🔴 Red · 🟠 Orange · 🟡 Yellow · 🟢 Green · 🔵 Blue · 🟣 Purple · ⚪️ Gray

Without a tag, **Send to Calculator** falls back to guessing — it picks whichever
detected `Gallery.hpappdir` holds the most images, which may be the wrong copy — and the
panel can't tell you which folder to drag onto the HP Prime. Tagging also requires
Spotlight indexing to be enabled for the volume the folder lives on.

---

## Quick start

```bash
# 1. Install the converter's Python deps into .venv and verify Node
make install

# 2. Launch the web panel (opens http://localhost:4173 in your browser)
make web
```

Then in the browser:

1. **Add PDFs or images** (step 1) — drag them in, **Upload Files**, or **Upload Folder**
   (whole folders, including nested files). Drag rows to set the order.
2. **Convert → Deploy → Send** (step 2) — one button runs the whole pipeline.
3. **Drag the color-tagged `Gallery.hpappdir`** onto the HP Prime in the Connectivity Kit to finish.

Prefer the terminal? `make run` converts everything in `pdfs/` + `images/` into `output/`.

---

## The web control panel

A local Node server (`gallery-web/server.js`) serves a single-page UI and performs the
filesystem work a browser sandbox can't.

### Features

- **One-click pipeline** — *Convert → Deploy → Send to Calculator* in a single button,
  with a 3-step progress tracker. Individual steps are available under **Advanced**.
- **Live auto-refresh (no buttons to click)** — the panel keeps itself up to date:
  - **Push updates (instant):** a Server-Sent-Events stream (`/api/events`) backed by
    `fs.watch` on `pdfs/`, `images/`, `output/`, and the deployed `Gallery.hpappdir`.
    The status, file list, and thumbnails update the moment files change.
  - **Safety-net poll (every 3 s):** covers what can't be watched — the HP Connectivity
    Kit process and the calculator's USB connection. A pulsing **live** pill shows the
    current mode (instant vs. polling) and last-checked time.
- **Status dashboard** — counts for *to convert → converted → in Gallery*, plus the
  detected Gallery folder, Connectivity Kit state, and whether an HP Prime is on USB.
- **Flexible uploads** — pick individual **files**, a **whole folder** (nested files
  included), or drag-and-drop. Accepts PDF and a wide range of images — JPG, PNG,
  **HEIC / HEIF / AVIF**, TIFF, WebP, BMP, GIF; anything else in a folder is skipped.
  **HEIC / HEIF / AVIF are transcoded to JPG automatically on upload** (full resolution,
  camera rotation applied) so everything downstream only deals with standard images.
- **Per-file thumbnails** — every uploaded file shows a small preview right in the
  list: images render directly, PDFs show their first page (rendered on demand and
  cached). Falls back to a type icon if a preview can't be made.
- **Live conversion progress** — converting streams a running page count into the
  Convert step and Advanced status as each slide is written.
- **Drag-to-reorder uploads** — the order you set drives both the converter's page
  numbering and the gallery order. Saved to `.source_order.json`.
- **Auto-detect + remembered Gallery folder** — scans Documents / Desktop / Downloads
  for a valid Gallery project and remembers it across restarts (`.gallery_root.json`);
  the **Detect Gallery** button re-scans on demand.
- **Smart action gating** — actions disable themselves with an explanatory tooltip when
  they can't run yet (e.g. *Send* is disabled until the Kit is installed and images are
  deployed) instead of failing after a click.
- **Maintenance** (expanded by default for quick access; each action confirms first) —
  *Clean All* empties `output/`, `pdfs/`, `images/` **and** clears every image from the
  Gallery; *Clear Output* empties only `output/`; *Clean Gallery* strips images from
  `Gallery.hpappdir`. All keep `icon.png` and the app files.
- **Calculator function reference** — every Gallery control mapped to its HP Prime key.
- **Accessible** — live regions for the log/toasts, keyboard-operable controls, and
  labeled icon buttons.

### Running it directly

```bash
cd gallery-web
node server.js                 # http://localhost:4173
PORT=5000 node server.js       # custom port
```

Or double-click **`gallery-web/start.command`** in Finder (launches + opens the browser).

---

## The converter (`pdf_to_png_pages.py`)

Drop files into `pdfs/` and/or `images/`, run the script, get 320×240 JPGs in `output/`.

- **PDF pages** are rendered at a supersampled scale, **auto-cropped** of near-white
  margins, **letterboxed** onto a 320×240 white canvas, then sharpened (LANCZOS
  downscale + a light unsharp pass) for clear type and lines.
- **Standalone images** (JPG, PNG, HEIC/HEIF/AVIF, TIFF, WebP, BMP, GIF) are fit to
  320×240. The default fill mode is `stretch` (fills the frame edge-to-edge); `cover`
  (scale + center-crop) and `letterbox` (white bars) are also available. HEIC/HEIF/AVIF
  require `pillow-heif` (installed by `make install`); without it they're skipped.
- **Smart filenames** — PDF page titles are mined from the slide's top/centered heading
  to produce compact, ordered names like `p3_Linked_Lists.jpg` (capped at 22 chars).
  Legacy `stem_pNN.jpg` naming is available too.
- **Ordering** honors the web UI's manual order (`.source_order.json`); files not in it
  fall back to upload time. A single page counter runs across all sources.

### Tuning (environment variables)

| Variable | Values | Effect |
|----------|--------|--------|
| `LEGACY_PAGE_NAMES` | `1`/`0` | Use simple `stem_pNN.jpg` names instead of title-based ones |
| `SKIP_BLANK_PAGES`  | `1`/`0` | Skip near-empty pages |
| `IMAGE_FILL_MODE`   | `stretch` / `cover` / `letterbox` | How images fill the 320×240 frame |

Other quality knobs (render scale, JPEG quality, unsharp, crop threshold) are constants
near the top of the script.

---

## Make targets

| Target | What it does |
|--------|--------------|
| `make install` | `uv sync` (Python deps into `.venv`) + check Node |
| `make run` | Convert everything in `pdfs/` + `images/` → `output/` |
| `make run-legacy` | Same, but legacy `stem_pNN.jpg` filenames |
| `make web` | Launch the web panel (frees the port first; `PORT=` overridable) |
| `make clean` | Empty `output/`, `pdfs/`, and `images/` |
| `make clear-output` | Empty only `output/` |
| `make clear-pdfs` | Empty only `pdfs/` |
| `make clean-gallery` | Strip images from `Gallery.hpappdir` (keeps `icon.png` + app files) |
| `make sync-gallery` | Copy `output/*.jpg` into `Gallery.hpappdir` |

---

## Repository layout

```
pdf_to_png_pages.py     # the converter
Makefile                # install / run / web / maintenance targets
pyproject.toml          # Python project + deps (PyMuPDF, Pillow, pillow-heif)
pdfs/                   # drop PDFs here (upload target)
images/                # drop images here (upload target)
output/                # converted 320×240 JPGs land here
gallery-web/
  server.js            # zero-dependency Node control panel + API
  public/index.html    # the single-page UI
  start.command        # double-click launcher (macOS)
.source_order.json      # manual file order (set by drag-to-reorder)
.gallery_root.json      # remembered Gallery project folder
```

---

## Calculator controls (Gallery app)

| Action | Key | Action | Key |
|--------|-----|--------|-----|
| Next / Previous image | D-Pad ◀ ▶ | Zoom in / out | `+` / `−` |
| Scroll up/down/left/right | `8` `2` `4` `6` | Center & fit | `5` |
| Invert colors | `+/−` | Blackout (panic) | `DEL` |
| Hide app | `HOME` | Exit viewer | `ON` / `ESC` |
| Pinch-zoom / drag-pan | touch | File list, Go-to-page, Delete, Options, About | `VIEW` menu |

---

## HTTP API (reference)

| Method | Route | Purpose |
|--------|-------|---------|
| GET  | `/api/status` | counts + current Gallery root |
| GET  | `/api/events` | **SSE** stream: `change`, `convert-start/-progress/-done` |
| GET  | `/api/detect` | scan for Gallery folders (`?force=1` to re-choose) |
| POST | `/api/set-root` | `{path}` set + remember the root |
| POST | `/api/upload` | save a PDF (→ `pdfs/`) or image (→ `images/`); HEIC/HEIF/AVIF → JPG · `X-Filename` header |
| GET  | `/api/sources` | list uploaded files in manual order |
| POST | `/api/reorder` | `{order}` persist the manual file order |
| POST | `/api/delete-source` | `{name}` delete one uploaded file |
| POST | `/api/clear-sources` | empty `pdfs/` + `images/` |
| POST | `/api/convert` | run the converter (streams progress over SSE) |
| GET  | `/api/thumb?name=` | preview of an uploaded file (PDF first page, or the image) |
| POST | `/api/deploy` | copy `output/` images into `Gallery.hpappdir` |
| GET  | `/api/calc-status` | Kit installed/running + HP Prime on USB |
| POST | `/api/send-to-calc` | open Documents + search; report the color-tagged folder to drag |
| POST | `/api/clean` | empty `output/` + `pdfs/` + `images/` **and** clear Gallery images |
| POST | `/api/clear-output` · `/api/clean-gallery` | empty `output/` · strip Gallery images |

---

## Limitations

- **The final drag is manual.** macOS blocks *synthetic* drag-and-drop, so a folder
  can't be scripted into the Java-based Connectivity Kit. The panel sets everything up —
  brings the Kit forward, opens Documents, searches for `Gallery.hpappdir`, and tells you
  exactly which folder (by its Finder **color tag**) to drag — but you make the final drop.
- **macOS-specific:** detection and the hand-off rely on macOS tools (`ioreg`, `mdfind`,
  Finder/AppleScript). The converter itself is cross-platform.

---

## Credits & license

- **Gallery** app for the HP Prime — *Gallery v2.4.0*, HP-PPL, **GPL-3.0**,
  © Manuel Andrés Vélez, 2023.
- This loader (converter + web panel) runs locally on your Mac and orchestrates that app.
</content>
</invoke>
