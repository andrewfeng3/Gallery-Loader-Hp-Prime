#!/usr/bin/env bash
# =============================================================================
#  run.bash - macOS / Linux equivalent of "make install" + "make web".
#
#    ./run.bash            install deps, then launch the web loader (default)
#    ./run.bash install    install deps only
#    ./run.bash convert    install deps, convert pdfs/ -> output/, then launch
#    ./run.bash web        launch the web loader only (skip install)
#    ./run.bash help       show this list
#
#  Port override:  PORT=4174 ./run.bash
# =============================================================================
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")"

ACTION="${1:-all}"
PORT="${PORT:-4173}"
VENV_PY="$PWD/.venv/bin/python"

usage() {
  cat <<EOF

Usage: ./run.bash [all|install|convert|web|help]

  all       (default) install dependencies, then launch the web loader
  install   install dependencies only
  convert   install, convert pdfs/ to output/, then launch the web loader
  web       launch the web loader only
  help      show this message

Set a different port with:  PORT=4174 ./run.bash
EOF
}

have() { command -v "$1" >/dev/null 2>&1; }

# -----------------------------------------------------------------------------
#  Install: Python deps into .venv (uv preferred, venv + pip as fallback)
# -----------------------------------------------------------------------------
do_install() {
  echo
  echo "=== Installing dependencies ==="

  if have uv; then
    echo "Using uv to sync Python dependencies..."
    uv sync
  else
    echo "uv not found - falling back to venv + pip."
    echo "    Tip: install uv for much faster syncs:"
    echo "         curl -LsSf https://astral.sh/uv/install.sh | sh"

    local base_py=""
    for candidate in python3 python; do
      if have "$candidate"; then base_py="$candidate"; break; fi
    done
    if [[ -z "$base_py" ]]; then
      echo "[X] Python 3.10+ not found on PATH. Install it: https://www.python.org/downloads/" >&2
      exit 1
    fi

    if [[ ! -x "$VENV_PY" ]]; then
      echo "Creating virtual environment in .venv ..."
      "$base_py" -m venv .venv
    fi

    echo "Installing requirements.txt ..."
    "$VENV_PY" -m pip install --upgrade pip
    "$VENV_PY" -m pip install -r requirements.txt
  fi

  if [[ ! -x "$VENV_PY" ]]; then
    echo "[X] Expected interpreter missing: $VENV_PY" >&2
    exit 1
  fi

  # Working directories the converter and the web uploader expect.
  mkdir -p pdfs images output gallery-web/uploads

  if have node; then
    echo "[OK] Node $(node --version) found - web app ready."
  else
    echo "[warn] Node 18+ is required to run the web app. Get it: https://nodejs.org/"
  fi

  echo "[OK] Dependencies installed."
}

# -----------------------------------------------------------------------------
#  Convert every PDF in pdfs/ to slide images in output/  (same as "make run")
# -----------------------------------------------------------------------------
do_convert() {
  echo
  echo "=== Converting PDFs in pdfs/ to output/ ==="
  "$VENV_PY" pdf_to_png_pages.py
}

# -----------------------------------------------------------------------------
#  Launch the Gallery web loader  (same as "make web")
# -----------------------------------------------------------------------------
disclaimer() {
  cat <<'EOF'

  ------------------------------------------------------------------------
   DISCLAIMER: tag Gallery.hpappdir with a Finder COLOR, or auto-detect fails
  ------------------------------------------------------------------------
   The panel finds the *correct* Gallery.hpappdir by its colored folder tag
   (Spotlight: mdfind ... kMDItemUserTags). An untagged folder is invisible
   to that lookup.

   In Finder: right-click Gallery.hpappdir -> pick a color.
   Any standard tag works: Red, Orange, Yellow, Green, Blue, Purple, Gray.

   Untagged, "Send to Calculator" falls back to guessing the folder with the
   most images - which may be the wrong copy.
  ------------------------------------------------------------------------
EOF
}

open_url() {
  local url="$1"
  if have open; then open "$url"                      # macOS
  elif have xdg-open; then xdg-open "$url" >/dev/null 2>&1   # Linux desktop
  else echo "Open $url in your browser."; fi
}

free_port() {
  echo "Freeing port $PORT if busy..."
  if have lsof; then
    lsof -ti "tcp:$PORT" | xargs kill -9 2>/dev/null || true
  elif have fuser; then
    fuser -k "$PORT/tcp" >/dev/null 2>&1 || true
  fi
  sleep 0.4
}

do_web() {
  if ! have node; then
    echo "[X] Node 18+ is required to run the web app. Get it: https://nodejs.org/" >&2
    exit 1
  fi

  disclaimer
  echo
  free_port
  echo "Starting Gallery web loader on http://localhost:$PORT ..."
  ( sleep 1; open_url "http://localhost:$PORT" ) &
  PORT="$PORT" exec node gallery-web/server.js
}

case "$ACTION" in
  all)     do_install; do_web ;;
  install) do_install ;;
  convert) do_install; do_convert; do_web ;;
  web)     do_web ;;
  help|-h|--help) usage ;;
  *)       echo "Unknown option: $ACTION"; usage; exit 1 ;;
esac
