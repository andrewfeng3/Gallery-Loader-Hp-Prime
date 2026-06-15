.PHONY: install clean clean-output clear-pdfs clean-gallery sync-gallery run run-legacy web

# Install everything needed to run the converter + web app.
# Python deps (PyMuPDF, Pillow) go into .venv via `uv sync`; Node runs the web app.
install:
	@command -v uv >/dev/null 2>&1 || { echo "❌ uv not found. Install it:  curl -LsSf https://astral.sh/uv/install.sh | sh"; exit 1; }
	uv sync
	@command -v node >/dev/null 2>&1 && echo "✅ Node $$(node --version) found — web app ready." || echo "⚠️  Node 18+ is required to run the web app (gallery-web)."
	@echo "✅ Done. Convert with 'make run', or launch the web app with 'make web'."

# Remove all generated images + all source PDFs and images (recreates empty dirs)
clean:
	rm -rf output
	mkdir -p output
	rm -rf pdfs
	mkdir -p pdfs
	rm -rf images
	mkdir -p images


clear-output:
	rm -rf output
	mkdir -p output
# Remove all PDFs in pdfs/ (recreates empty folder)
clear-pdfs:
	rm -rf pdfs
	mkdir -p pdfs

# In Gallery.hpappdir keep only:
# Gallery.hpapp, Gallery.hpappnote, Gallery.hpappprgm, icon.png
clean-gallery:
	python3 -c 'from pathlib import Path; import shutil; g=Path("/Users/deviousprius/Documents/Gallery-main/Gallery.hpappdir"); keep={"Gallery.hpapp","Gallery.hpappnote","Gallery.hpappprgm","icon.png"}; \
print(f"Gallery folder not found, skipping: {g}") if not g.exists() else [shutil.rmtree(c) if c.is_dir() else c.unlink(missing_ok=True) for c in g.iterdir() if c.name not in keep] or print("Gallery cleanup complete.")'

# Copy generated output images into Gallery-main folder
sync-gallery:
	python3 -c 'from pathlib import Path; import shutil; src=Path("/Users/deviousprius/Documents/pdfconverted/output"); dst=Path("/Users/deviousprius/Documents/Gallery-main/Gallery.hpappdir"); dst.mkdir(parents=True, exist_ok=True); files=sorted(src.glob("*.jpg")); \
[shutil.copy2(p, dst / p.name) for p in files]; copied=len(files); \
print(f"Copied {copied} jpg file(s) to {dst}")'

# Convert all PDFs in pdfs/ to PNGs in output/
run:
	.venv/bin/python pdf_to_png_pages.py

# Same as run, but legacy filenames only: <stem>_page_01.png (no title slug)
run-legacy:
	LEGACY_PAGE_NAMES=1 .venv/bin/python pdf_to_png_pages.py

# Launch the Gallery web loader and open it in the browser (PORT overridable).
# Frees the port first so a stale instance doesn't cause EADDRINUSE.
web:
	@PORT=$${PORT:-4173}; export PORT; \
	echo "Freeing port $$PORT if busy..."; \
	lsof -ti tcp:$$PORT | xargs kill -9 2>/dev/null || true; \
	sleep 0.4; \
	echo "Starting Gallery web loader on http://localhost:$$PORT ..."; \
	( sleep 1; open "http://localhost:$$PORT" ) & \
	node gallery-web/server.js
