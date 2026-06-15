#!/usr/bin/env python3
"""
Drop PDF files into the "pdfs" folder and/or images into the "images" folder,
run this script, get 320x240 JPGs in "output".

Naming uses compact output (max 22 chars before .jpg):
default <stem>_pNN_<title>.jpg, legacy mode <stem>_pNN.jpg. Standalone images
(no slide text to mine) are named pNN_<filename-slug>.jpg in the same scheme.

Each PDF page / image becomes a 320x240 JPG (letterboxed). Near-white
margins are cropped before scaling so content fills the frame better. Supersampled LANCZOS
downscale and a light unsharp pass keep type and lines clear.
"""

from __future__ import annotations

import json
import os
import re
import sys
import unicodedata
from pathlib import Path

BASE = Path(__file__).resolve().parent
_VENV_PYTHON = BASE / ".venv" / "bin" / "python3"
# If the project venv exists, always run with it (fixes "python3 script.py" using system Python).
if _VENV_PYTHON.is_file() and Path(sys.executable).resolve() != _VENV_PYTHON.resolve():
    script = Path(__file__).resolve()
    os.execv(str(_VENV_PYTHON), [str(_VENV_PYTHON), str(script)] + sys.argv[1:])

try:
    import fitz  # PyMuPDF
    from PIL import Image, ImageFilter, ImageOps
except ModuleNotFoundError:
    print(
        "Missing dependencies (PyMuPDF / Pillow). From the project folder run:\n"
        "  python3 -m venv .venv && .venv/bin/pip install -r requirements.txt\n"
        "Then run again, or use: .venv/bin/python pdf_to_png_pages.py",
        file=sys.stderr,
    )
    raise SystemExit(1) from None

# Enable HEIC/HEIF/AVIF input in Pillow when pillow-heif is installed (optional).
# Without it, those uploads are simply skipped instead of breaking the whole run.
try:
    import pillow_heif

    pillow_heif.register_heif_opener()
    try:
        pillow_heif.register_avif_opener()
    except Exception:  # noqa: BLE001 - older pillow-heif lacks AVIF; HEIC/HEIF still work
        pass
except Exception:  # noqa: BLE001 - HEIC just won't convert; other formats unaffected
    pass

PDF_DIR = BASE / "pdfs"
IMG_DIR = BASE / "images"
OUT_DIR = BASE / "output"
# Manual source ordering saved by the web UI (drag-to-reorder); a JSON list of names.
ORDER_FILE = BASE / ".source_order.json"
GALLERY_HPAPPDIR = Path("/Users/deviousprius/Documents/Gallery-main/Gallery.hpappdir")

# Raster image inputs handled alongside PDFs (converted to the same 320x240 schema).
IMAGE_EXTS = {".jpg", ".jpeg", ".jfif", ".png", ".bmp", ".gif", ".tif", ".tiff", ".webp", ".heic", ".heif", ".avif"}

WIDTH = 320
HEIGHT = 240
# How uploaded raster images fill the 320x240 frame (PDF pages always letterbox):
#   "stretch"   -> resize to exactly 320x240, no crop, no white border (may distort)
#   "cover"     -> scale to cover + center-crop the overflow (no distort, trims edges)
#   "letterbox" -> fit inside + white bars (old behavior)
IMAGE_FILL_MODE = "stretch"
# Rasterize the page so its longest side is roughly this many pixels before fitting to WIDTH×HEIGHT.
# Higher = sharper (more supersampling) but slower and more memory.
TARGET_PRERESIZE_LONG_EDGE = 1600
MIN_RENDER_SCALE = 2.5
MAX_RENDER_SCALE = 14.0
# Mild unsharp after downscale to restore edge clarity (radius tuned for ~320px wide output).
UNSHARP_RADIUS = 0.55
UNSHARP_PERCENT = 70
UNSHARP_THRESHOLD = 2
# JPEG output settings.
JPEG_QUALITY = 90
JPEG_OPTIMIZE = True
JPEG_PROGRESSIVE = False
# Auto-crop: grayscale values at or above this are treated as white margin (0–255).
CROP_WHITE_THRESHOLD = 246
# Pixels of padding after tight crop so anti-aliased edges are not shaved off.
CROP_PAD_PX = 2
# Optional blank-page skip (disabled by default so all pages are emitted).
SKIP_BLANK_PAGES = False
# Skip page only if non-white coverage is below this ratio.
MIN_CONTENT_RATIO = 0.001
# Max heading slug length appended to each output filename.
MAX_HEADING_SLUG_CHARS = 56
# Heading extraction targets the centered title near top of slide.
HEADING_TOP_REGION_FRACTION = 0.35
HEADING_CENTER_BONUS_WIDTH_FRACTION = 0.55
HEADING_MAX_TOP_Y_FALLBACK_FRACTION = 0.5
# True → filenames like MyDeck_p01.jpg (no title slug). Env LEGACY_PAGE_NAMES=1 overrides.
LEGACY_SIMPLE_PAGE_NAMES = False
# Max filename length before extension (e.g. 22 => "name.jpg" has 26 chars total).
MAX_BASENAME_CHARS = 22


def legacy_page_names_enabled() -> bool:
    v = os.environ.get("LEGACY_PAGE_NAMES", "").strip().lower()
    if v in ("1", "true", "yes", "on"):
        return True
    if v in ("0", "false", "no", "off"):
        return False
    return LEGACY_SIMPLE_PAGE_NAMES


def skip_blank_pages_enabled() -> bool:
    v = os.environ.get("SKIP_BLANK_PAGES", "").strip().lower()
    if v in ("1", "true", "yes", "on"):
        return True
    if v in ("0", "false", "no", "off"):
        return False
    return SKIP_BLANK_PAGES


def render_scale_for_page(page: fitz.Page) -> float:
    rect = page.rect
    long_pt = max(rect.width, rect.height)
    if long_pt < 1e-6:
        return MIN_RENDER_SCALE
    s = TARGET_PRERESIZE_LONG_EDGE / long_pt
    return max(MIN_RENDER_SCALE, min(MAX_RENDER_SCALE, s))


def render_page_rgba(page: fitz.Page, render_scale: float) -> Image.Image:
    mat = fitz.Matrix(render_scale, render_scale)
    pix = page.get_pixmap(matrix=mat, alpha=True, annots=True)
    return Image.frombytes("RGBA", (pix.width, pix.height), pix.samples)


def crop_white_margins(im: Image.Image) -> Image.Image:
    """Tighten the raster to a bounding box around non-(near-)white pixels."""
    im = im.convert("RGBA")
    rgb = Image.new("RGB", im.size, (255, 255, 255))
    rgb.paste(im, mask=im.split()[3])
    lum = rgb.convert("L")
    # Non-zero in mask = content (darker than margin threshold)
    mask = lum.point(lambda p: 255 if p < CROP_WHITE_THRESHOLD else 0)
    bbox = mask.getbbox()
    if bbox is None:
        return im
    left, top, right, bottom = bbox
    pad = CROP_PAD_PX
    left = max(0, left - pad)
    top = max(0, top - pad)
    right = min(im.width, right + pad)
    bottom = min(im.height, bottom + pad)
    if right - left < 2 or bottom - top < 2:
        return im
    return im.crop((left, top, right, bottom))




def has_visible_content(im: Image.Image) -> bool:
    """Return True when the rendered page has meaningful non-white content."""
    im = im.convert("RGBA")
    rgb = Image.new("RGB", im.size, (255, 255, 255))
    rgb.paste(im, mask=im.split()[3])
    lum = rgb.convert("L")
    content_mask = lum.point(lambda p: 255 if p < CROP_WHITE_THRESHOLD else 0)
    bbox = content_mask.getbbox()
    if bbox is None:
        return False
    non_white = sum(content_mask.histogram()[1:])
    total = im.width * im.height
    return (non_white / max(total, 1)) >= MIN_CONTENT_RATIO

def letterbox_to_size(
    im: Image.Image,
    width: int,
    height: int,
    background: tuple[int, int, int] = (255, 255, 255),
) -> Image.Image:
    im = im.convert("RGBA")
    fitted = ImageOps.contain(im, (width, height), method=Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (width, height), (*background, 255))
    ox = (width - fitted.width) // 2
    oy = (height - fitted.height) // 2
    canvas.paste(fitted, (ox, oy), fitted)
    return canvas


def fit_image_to_size(im: Image.Image, width: int, height: int) -> Image.Image:
    """Fill a raster image into width x height per IMAGE_FILL_MODE (no white border by default)."""
    im = im.convert("RGBA")
    mode = (os.environ.get("IMAGE_FILL_MODE") or IMAGE_FILL_MODE).strip().lower()
    if mode == "cover":
        # Scale to cover the whole frame, then center-crop the overflow (no distortion).
        return ImageOps.fit(im, (width, height), method=Image.Resampling.LANCZOS, centering=(0.5, 0.5))
    if mode == "letterbox":
        return letterbox_to_size(im, width, height)
    # Default "stretch": resize to exactly width x height (fills frame, no crop, may distort).
    return im.resize((width, height), Image.Resampling.LANCZOS)


def flatten_and_sharpen(rgba: Image.Image) -> Image.Image:
    rgb = Image.new("RGB", rgba.size, (255, 255, 255))
    rgb.paste(rgba, mask=rgba.split()[3])
    return rgb.filter(
        ImageFilter.UnsharpMask(
            radius=UNSHARP_RADIUS,
            percent=UNSHARP_PERCENT,
            threshold=UNSHARP_THRESHOLD,
        )
    )


def slugify_heading(text: str, max_chars: int = MAX_HEADING_SLUG_CHARS) -> str:
    text = unicodedata.normalize("NFKD", text)
    text = "".join(ch for ch in text if not unicodedata.combining(ch))
    text = re.sub(r"\s+", " ", text).strip()
    text = text.replace("-", " ")
    text = re.sub(r"[^A-Za-z0-9 _]", "", text)
    text = text.replace(" ", "_").strip("_")
    text = re.sub(r"_{2,}", "_", text)
    if not text:
        return "no_heading"
    return text[:max_chars].rstrip("_") or "no_heading"


def compress_name_parts(text: str) -> str:
    """Apply project-specific short forms and remove noisy source suffixes."""
    t = text
    # Remove common source watermark text from filenames.
    t = re.sub(r"\(?(?:pdfgear(?:\.com)?)\)?", "", t, flags=re.IGNORECASE)
    # Common short-hands.
    t = re.sub(r"\blecture\b", "Lec", t, flags=re.IGNORECASE)
    t = re.sub(r"\bmemory\b", "mem", t, flags=re.IGNORECASE)
    t = re.sub(r"\bexample\b", "ex", t, flags=re.IGNORECASE)
    t = re.sub(r"\bchapter\b", "ch", t, flags=re.IGNORECASE)
    t = re.sub(r"\bsection\b", "sec", t, flags=re.IGNORECASE)
    t = re.sub(r"\s+", " ", t).strip(" _")
    return t


def safe_slug(text: str, *, max_chars: int) -> str:
    return slugify_heading(compress_name_parts(text), max_chars=max_chars)


def format_page_token(n: int) -> str:
    """Sequence token: p1..p9, pA10..pA99, pB100..pB999, pC1000+."""
    if n < 10:
        return f"p{n}"
    if n < 100:
        return f"pA{n}"
    if n < 1000:
        return f"pB{n}"
    return f"pC{n}"


def build_output_basename(
    pdf_stem: str, page_num: int, *, heading_slug: str, legacy_simple_names: bool
) -> str:
    """
    Build an output basename capped to MAX_BASENAME_CHARS.
    Title text is prioritized when trimming.
    Format:
      legacy: <stem>_pNN
      title : pNN_<heading>[_<stem>]
    """
    stem_slug = safe_slug(pdf_stem, max_chars=8)
    page_token = format_page_token(page_num)
    if legacy_simple_names:
        base = f"{stem_slug}_{page_token}"
        return base[:MAX_BASENAME_CHARS].rstrip("_")

    heading = safe_slug(heading_slug, max_chars=MAX_BASENAME_CHARS) or "no_heading"
    # Keep page + heading first; append short stem only if there is room.
    core_max = MAX_BASENAME_CHARS - len(page_token) - 1  # for "pNN_"
    heading = heading[:core_max].rstrip("_")
    if not heading:
        heading = "no_heading"
    base = f"{page_token}_{heading}"
    if stem_slug and len(base) + 1 + len(stem_slug) <= MAX_BASENAME_CHARS:
        base = f"{base}_{stem_slug}"
    return base[:MAX_BASENAME_CHARS].rstrip("_")


def is_bad_heading_candidate(text: str) -> bool:
    t = re.sub(r"\s+", " ", text).strip()
    tl = t.lower()
    if not t or len(t) < 6:
        return True
    # Filter common non-title fragments.
    if re.fullmatch(r"(lec|lecture)\s*[-:]?\s*\d+[a-z]?", tl):
        return True
    if re.fullmatch(r"page\s*\d+", tl):
        return True
    if re.fullmatch(r"\d+", tl):
        return True
    if tl in {"review", "summary", "agenda", "outline"}:
        return True
    # Reject very symbol-heavy lines.
    alnum = sum(ch.isalnum() for ch in t)
    if alnum < max(4, len(t) // 3):
        return True
    return False


def extract_page_heading(page: fitz.Page) -> str:
    """
    Pick the slide title from the upper, centered area using text block geometry.
    Falls back to first readable line if geometry data is sparse.
    """
    rect = page.rect
    page_center_x = rect.width / 2.0
    max_top_y = rect.height * HEADING_TOP_REGION_FRACTION
    center_half_width = rect.width * (HEADING_CENTER_BONUS_WIDTH_FRACTION / 2.0)

    candidates: list[tuple[float, str, float]] = []

    text_dict = page.get_text("dict") or {}
    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            if not spans:
                continue

            # Compose line text from spans in reading order.
            line_text = " ".join((s.get("text") or "").strip() for s in spans).strip()
            line_text = re.sub(r"\s+", " ", line_text)
            if not re.search(r"[A-Za-z]", line_text):
                continue
            if is_bad_heading_candidate(line_text):
                continue

            x0, y0, x1, _ = line.get("bbox", (0.0, 0.0, 0.0, 0.0))
            if y0 > max_top_y:
                continue

            font_size = max(float(s.get("size", 0.0) or 0.0) for s in spans)
            line_center_x = (x0 + x1) / 2.0
            center_distance = abs(line_center_x - page_center_x)
            center_score = max(0.0, 1.0 - (center_distance / max(center_half_width, 1.0)))
            top_score = max(0.0, 1.0 - (y0 / max(max_top_y, 1.0)))
            length_score = min(len(line_text), 80) / 80.0

            # Prefer large-font, centered, near-top lines (typical slide headers).
            score = (font_size * 3.8) + (center_score * 9.0) + (top_score * 2.3) + length_score
            candidates.append((score, line_text, y0))

    if candidates:
        candidates.sort(key=lambda x: x[0], reverse=True)
        best_score, best_text, best_y = candidates[0]

        # Merge a second nearby top-center line when it is likely wrapped title text.
        # This helps recover full headings split across two lines.
        second_text = ""
        for score, txt, y0 in candidates[1:]:
            if y0 >= best_y and (y0 - best_y) <= (page.rect.height * 0.08):
                if abs(len(txt) - len(best_text)) < 90 and score >= (best_score * 0.55):
                    second_text = txt
                    break
        full = f"{best_text} {second_text}".strip()
        return slugify_heading(full)

    # Secondary pass: allow a little lower on the page but keep strict filtering.
    max_top_y_fallback = rect.height * HEADING_MAX_TOP_Y_FALLBACK_FRACTION
    for block in text_dict.get("blocks", []):
        if block.get("type") != 0:
            continue
        for line in block.get("lines", []):
            spans = line.get("spans", [])
            if not spans:
                continue
            line_text = " ".join((s.get("text") or "").strip() for s in spans).strip()
            line_text = re.sub(r"\s+", " ", line_text)
            if is_bad_heading_candidate(line_text):
                continue
            _, y0, _, _ = line.get("bbox", (0.0, 0.0, 0.0, 0.0))
            if y0 <= max_top_y_fallback:
                return slugify_heading(line_text)

    # Fallback: old behavior if no structured line candidate is found.
    text = page.get_text("text") or ""
    for raw in text.splitlines():
        line = re.sub(r"\s+", " ", raw).strip()
        if len(line) < 4:
            continue
        if not re.search(r"[A-Za-z]", line):
            continue
        return slugify_heading(line)
    return "no-heading"


def save_jpg(im: Image.Image, out_path: Path) -> None:
    im.save(
        out_path,
        format="JPEG",
        quality=JPEG_QUALITY,
        optimize=JPEG_OPTIMIZE,
        progressive=False,
    )


def cleanup_gallery_hpappdir() -> None:
    """
    In Gallery.hpappdir, keep only:
      - Gallery.hpapp
      - Gallery.hpappnote
      - Gallery.hpappprgm
      - icon.png
    Delete all other files and folders.
    """
    if not GALLERY_HPAPPDIR.exists():
        print(f"Gallery folder not found, skipping cleanup: {GALLERY_HPAPPDIR}")
        return

    keep_names = {
        "Gallery.hpapp",
        "Gallery.hpappnote",
        "Gallery.hpappprgm",
        "icon.png",
    }

    # Delete all children not in keep_names (files and directories).
    for child in GALLERY_HPAPPDIR.iterdir():
        if child.name in keep_names:
            continue
        if child.is_dir():
            for nested in sorted(child.rglob("*"), reverse=True):
                if nested.is_file() or nested.is_symlink():
                    nested.unlink(missing_ok=True)
                elif nested.is_dir():
                    nested.rmdir()
            child.rmdir()
        else:
            child.unlink(missing_ok=True)

    print(f"Gallery cleanup complete: kept {', '.join(sorted(keep_names))}")


def convert_pdf(
    pdf_path: Path,
    out_dir: Path,
    *,
    legacy_simple_names: bool,
    skip_blank_pages: bool,
    start_seq: int,
) -> int:
    doc = fitz.open(pdf_path)
    try:
        n = len(doc)
        if n == 0:
            print(f"Skipping (no pages): {pdf_path.name}", file=sys.stderr)
            return 0

        stem = pdf_path.stem
        stem_slug = safe_slug(stem, max_chars=MAX_BASENAME_CHARS)
        # Remove previous renders for this PDF so old naming variants don't accumulate.
        for old in out_dir.glob(f"{stem}_page_*.png"):
            old.unlink(missing_ok=True)
        for old in out_dir.glob(f"{stem}_page_*.jpg"):
            old.unlink(missing_ok=True)
        # Also clear current compact naming style for this stem.
        for old in out_dir.glob(f"{stem_slug}_p*.jpg"):
            old.unlink(missing_ok=True)

        written = 0
        for i in range(n):
            page = doc[i]
            scale = render_scale_for_page(page)
            rgba = render_page_rgba(page, scale)
            if skip_blank_pages and not has_visible_content(rgba):
                print(f"Skipping blank page: {stem} page {i + 1}")
                continue
            seq = start_seq + written
            rgba = crop_white_margins(rgba)
            out_im = letterbox_to_size(rgba, WIDTH, HEIGHT)
            bg = flatten_and_sharpen(out_im)
            if legacy_simple_names:
                base = build_output_basename(
                    stem, seq, heading_slug="", legacy_simple_names=True
                )
            else:
                heading_slug = extract_page_heading(page)
                base = build_output_basename(
                    stem, seq, heading_slug=heading_slug, legacy_simple_names=False
                )
            out_path = out_dir / f"{base}.jpg"
            save_jpg(bg, out_path)
            print(out_path)
            written += 1
        return written
    finally:
        doc.close()


def build_image_basename(img_stem: str, seq: int) -> str:
    """
    Name a converted raster image with the same compact scheme as PDF pages.
    A standalone image has no slide text to mine, so the filename slug is the title:
      pNN_<filename-slug>
    """
    page_token = format_page_token(seq)
    core_max = max(1, MAX_BASENAME_CHARS - len(page_token) - 1)  # room for "pNN_"
    heading = safe_slug(img_stem, max_chars=core_max) or "image"
    base = f"{page_token}_{heading}"
    return base[:MAX_BASENAME_CHARS].rstrip("_")


def convert_image(img_path: Path, out_dir: Path, *, legacy_simple_names: bool, start_seq: int) -> int:
    """Convert one raster image to a 320x240 JPG using the same pipeline as PDF pages."""
    try:
        im = Image.open(img_path)
        im.load()
    except Exception as exc:  # noqa: BLE001 - report and skip unreadable images
        print(f"Skipping (cannot open): {img_path.name}: {exc}", file=sys.stderr)
        return 0

    stem = img_path.stem
    if legacy_simple_names:
        base = build_output_basename(stem, start_seq, heading_slug="", legacy_simple_names=True)
    else:
        base = build_image_basename(stem, start_seq)

    # Drop earlier renders of this same source (its page number may shift between runs).
    key = safe_slug(stem, max_chars=12)
    if key:
        for old in out_dir.glob(f"p*_{key}*.jpg"):
            old.unlink(missing_ok=True)
        for old in out_dir.glob(f"{key}*_p*.jpg"):
            old.unlink(missing_ok=True)

    # Fill the 320x240 frame edge-to-edge (default "stretch": no white border, no crop).
    out_im = fit_image_to_size(im, WIDTH, HEIGHT)
    bg = flatten_and_sharpen(out_im)
    out_path = out_dir / f"{base}.jpg"
    save_jpg(bg, out_path)
    print(out_path)
    return 1


def load_source_order() -> dict[str, int]:
    """Manual order saved by the web UI: {filename: position}. Empty if none."""
    try:
        data = json.loads(ORDER_FILE.read_text())
        if isinstance(data, list):
            return {str(name): i for i, name in enumerate(data)}
    except Exception:  # noqa: BLE001 - missing/invalid order file just means "use upload time"
        pass
    return {}


def main() -> int:
    PDF_DIR.mkdir(parents=True, exist_ok=True)
    IMG_DIR.mkdir(parents=True, exist_ok=True)
    OUT_DIR.mkdir(parents=True, exist_ok=True)

    # Gather PDFs + images and order them by the user's MANUAL order (drag-to-reorder
    # in the web UI); files not in that list fall back to upload time (mtime). The
    # gallery numbering follows this order regardless of type (pdf or image).
    order_idx = load_source_order()
    sources: list[tuple[int, int, str, Path]] = []
    for p in PDF_DIR.glob("*.pdf"):
        if p.is_file() and not p.name.startswith("."):
            sources.append((order_idx.get(p.name, 10**9), p.stat().st_mtime_ns, "pdf", p))
    for p in IMG_DIR.iterdir():
        if p.is_file() and not p.name.startswith(".") and p.suffix.lower() in IMAGE_EXTS:
            sources.append((order_idx.get(p.name, 10**9), p.stat().st_mtime_ns, "image", p))
    sources.sort(key=lambda t: (t[0], t[1], t[3].name))

    if not sources:
        print(f"Nothing to convert: no PDFs in {PDF_DIR} and no images in {IMG_DIR}.")
        return 0

    legacy = legacy_page_names_enabled()
    skip_blank = skip_blank_pages_enabled()
    print(
        "Output naming: "
        + ("legacy compact (stem_pNN)" if legacy else "compact with title priority (pNN_title)")
    )
    print("Blank pages: " + ("skip enabled" if skip_blank else "included"))

    # One global sequence counter, advancing through the sources in the chosen order.
    total = 0
    img_written = 0
    for _order, _mtime, kind, src_path in sources:
        if kind == "pdf":
            total += convert_pdf(
                src_path,
                OUT_DIR,
                legacy_simple_names=legacy,
                skip_blank_pages=skip_blank,
                start_seq=total + 1,
            )
        else:
            c = convert_image(src_path, OUT_DIR, legacy_simple_names=legacy, start_seq=total + 1)
            total += c
            img_written += c

    cleanup_gallery_hpappdir()

    pdf_pages = total - img_written
    print(
        f"Done. Wrote {total} image(s) to {OUT_DIR.resolve()} "
        f"({pdf_pages} from PDFs, {img_written} from images)."
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
