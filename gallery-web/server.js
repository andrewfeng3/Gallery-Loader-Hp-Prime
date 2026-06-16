//---------------------------------------------------------
//  Gallery Web Control Panel  -  local backend
//  Zero-dependency Node HTTP server.
//  Serves the UI and performs the real filesystem work that
//  a browser sandbox cannot do: detect the Gallery project
//  folder, accept uploaded PDFs, copy converted images into
//  Gallery.hpappdir, and run the project's clean operations.
//---------------------------------------------------------

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, spawnSync } = require('child_process');

const PORT = process.env.PORT ? Number(process.env.PORT) : 4173;
const HOME = os.homedir();
const SERVER_DIR = __dirname;
const PROJECT_DIR = path.resolve(SERVER_DIR, '..');      // .../pdfconverted
const OUTPUT_DIR = path.join(PROJECT_DIR, 'output');     // converted slide jpgs
const PDFS_DIR = path.join(PROJECT_DIR, 'pdfs');         // source PDFs (upload target)
const IMG_DIR = path.join(PROJECT_DIR, 'images');        // source images (upload target)
const THUMBS_DIR = path.join(PROJECT_DIR, '.thumbs');    // cached PDF first-page previews
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');
// Remembers the user's chosen / last-detected Gallery root across restarts.
const ROOT_FILE = path.join(PROJECT_DIR, '.gallery_root.json');

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png']);
// Raster image types accepted as upload sources (converted to 320x240 like PDF pages).
const SOURCE_IMAGE_EXT = new Set(['.jpg', '.jpeg', '.jfif', '.png', '.bmp', '.gif', '.tif', '.tiff', '.webp', '.heic', '.heif', '.avif']);
// Files the HP Prime app needs in place to identify a Gallery project.
const REQUIRED_ENTRIES = ['Gallery.hpappdir', 'Gallery.hpp', 'Images', 'LICENSE', 'README.md'];
// Files clean-gallery preserves inside Gallery.hpappdir.
const GALLERY_KEEP = new Set(['Gallery.hpapp', 'Gallery.hpappnote', 'Gallery.hpappprgm', 'icon.png']);

// Where the detected Gallery project root lives (set by /api/detect or /api/set-root).
let galleryRoot = null;
// True while pdf_to_png_pages.py is running, so we don't launch two at once.
let converting = false;
// Connected Server-Sent-Events clients (the browser panels) for live push updates.
const sseClients = new Set();

fs.mkdirSync(PDFS_DIR, { recursive: true });
fs.mkdirSync(IMG_DIR, { recursive: true });
fs.mkdirSync(OUTPUT_DIR, { recursive: true });
fs.mkdirSync(THUMBS_DIR, { recursive: true });

//---------------- helpers ----------------

function listByExt(dir, exts) {
  try {
    return fs.readdirSync(dir).filter((f) => {
      if (f.startsWith('.')) return false;
      return exts.has(path.extname(f).toLowerCase());
    });
  } catch {
    return [];
  }
}
const listImages = (dir) => listByExt(dir, IMAGE_EXT);
const listPdfs = (dir) => listByExt(dir, new Set(['.pdf']));
const listSrcImages = (dir) => listByExt(dir, SOURCE_IMAGE_EXT);

// Persisted manual ordering of source files (drag-to-reorder in the UI). A plain
// JSON array of filenames; both this server and pdf_to_png_pages.py read it.
const ORDER_FILE = path.join(PROJECT_DIR, '.source_order.json');
function loadOrder() {
  try { const a = JSON.parse(fs.readFileSync(ORDER_FILE, 'utf8')); return Array.isArray(a) ? a.map(String) : []; }
  catch { return []; }
}
function saveOrder(names) {
  try { fs.writeFileSync(ORDER_FILE, JSON.stringify(names, null, 2)); } catch {}
}

// All uploaded sources (PDFs + images), ordered by the saved manual order; any files
// not in that order (freshly uploaded) fall back to upload time (mtime) and append.
function listSourcesOrdered() {
  const items = [];
  for (const f of listPdfs(PDFS_DIR)) {
    try { items.push({ name: f, kind: 'pdf', mtime: fs.statSync(path.join(PDFS_DIR, f)).mtimeMs }); } catch {}
  }
  for (const f of listSrcImages(IMG_DIR)) {
    try { items.push({ name: f, kind: 'image', mtime: fs.statSync(path.join(IMG_DIR, f)).mtimeMs }); } catch {}
  }
  const order = loadOrder();
  const idx = new Map(order.map((n, i) => [n, i]));
  items.sort((a, b) => {
    const ia = idx.has(a.name) ? idx.get(a.name) : Infinity;
    const ib = idx.has(b.name) ? idx.get(b.name) : Infinity;
    if (ia !== ib) return ia - ib;
    return a.mtime - b.mtime;
  });
  return items.map(({ name, kind }) => ({ name, kind }));
}

function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}

// rm -rf <dir> && mkdir -p <dir>
function resetDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
}

// A folder is a Gallery project root if it contains every REQUIRED_ENTRIES item.
function validateRoot(dir) {
  const checks = {};
  let ok = true;
  for (const entry of REQUIRED_ENTRIES) {
    const present = fs.existsSync(path.join(dir, entry));
    checks[entry] = present;
    if (!present) ok = false;
  }
  return { ok, checks };
}

// Scan likely locations for a Gallery project folder.
function detectRoots() {
  const candidates = [];
  const seen = new Set();
  const add = (p) => {
    const abs = path.resolve(p);
    if (!seen.has(abs)) { seen.add(abs); candidates.push(abs); }
  };

  // Known/likely path first, then broad search locations.
  add(path.join(HOME, 'Documents', 'Gallery-main'));
  const searchRoots = [
    path.join(HOME, 'Documents'),
    path.join(HOME, 'Desktop'),
    path.join(HOME, 'Downloads'),
    HOME,
    PROJECT_DIR,
    path.resolve(PROJECT_DIR, '..'),
  ];
  for (const root of searchRoots) {
    add(root); // the root itself might be a Gallery project
    let children = [];
    try { children = fs.readdirSync(root); } catch { /* unreadable */ }
    for (const child of children) {
      if (child.startsWith('.')) continue;
      const full = path.join(root, child);
      if (isDir(full)) add(full);
    }
  }

  const matches = [];
  for (const dir of candidates) {
    if (!isDir(dir)) continue;
    const v = validateRoot(dir);
    if (v.ok) matches.push({ path: dir, checks: v.checks });
  }
  return matches;
}

// Return a usable gallery root, auto-detecting if one hasn't been chosen yet.
function ensureGalleryRoot() {
  if (galleryRoot && isDir(galleryRoot)) return galleryRoot;
  const matches = detectRoots();
  if (matches.length) setGalleryRoot(matches[0].path);
  return galleryRoot;
}

// Of all detected Gallery folders, pick the .hpappdir that actually has the most
// images (the one "with all the contents" the user wants to send to the calc).
function bestGalleryForSend() {
  const matches = detectRoots();
  let best = null, bestN = -1;
  for (const m of matches) {
    const n = listImages(path.join(m.path, 'Gallery.hpappdir'))
      .filter((f) => f.toLowerCase() !== 'icon.png').length;
    if (n > bestN) { bestN = n; best = m.path; }
  }
  return best || ensureGalleryRoot();
}

const KIT_APP = '/Applications/HP Connectivity Kit.app';
const kitInstalled = () => fs.existsSync(KIT_APP);

// Is the HP Connectivity Kit GUI process running?
function kitRunning() {
  const r = spawnSync('pgrep', ['-f', 'HP Connectivity Kit'], { encoding: 'utf8' });
  return !!(r.stdout && r.stdout.trim());
}

// Find the Gallery.hpappdir folder that carries a Finder color tag — the user's
// rule for "the right one" (the correct folder always has a colored dot).
function taggedGallery() {
  try {
    const r = spawnSync('mdfind', ['-onlyin', HOME,
      'kMDItemFSName == "Gallery.hpappdir" && kMDItemUserTags == "*"'],
      { encoding: 'utf8', timeout: 9000 });
    const paths = (r.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean).filter(isDir);
    return paths[0] || null;
  } catch {
    return null;
  }
}

// Read the Finder tag color name (e.g. "Purple") of a path, or null.
function tagColor(p) {
  try {
    const r = spawnSync('mdls', ['-name', 'kMDItemUserTags', p], { encoding: 'utf8' });
    const m = (r.stdout || '').match(/\(([^)]*)\)/);
    if (!m || !m[1].trim()) return null;
    return m[1].split(',')[0].trim().replace(/^"|"$/g, '').replace(/\n/g, '') || null;
  } catch {
    return null;
  }
}

// Is an HP Prime calculator present on USB? `ioreg` lists it as
// "USB Product Name" = "HP Prime" even when system_profiler does not.
function calcOnUsb() {
  try {
    const r = spawnSync('ioreg', ['-p', 'IOUSB', '-l', '-w', '0'], { encoding: 'utf8', timeout: 9000 });
    const txt = r.stdout || '';
    const connected = /HP Prime/i.test(txt) || /"USB Product Name"\s*=\s*"[^"]*Prime[^"]*"/i.test(txt);
    const m = txt.match(/"USB Product Name"\s*=\s*"([^"]*Prime[^"]*)"/i);
    return { connected, detail: connected ? (m ? m[1] : 'HP Prime') : null };
  } catch {
    return { connected: false, detail: null };
  }
}

function rootInfo(dir) {
  const v = validateRoot(dir);
  const hpappdir = path.join(dir, 'Gallery.hpappdir');
  return {
    path: dir,
    valid: v.ok,
    checks: v.checks,
    hpappdir,
    hpappdirImages: listImages(hpappdir).filter((f) => f.toLowerCase() !== 'icon.png').length,
  };
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > 400 * 1024 * 1024) { reject(new Error('upload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Strip any path components from a client-supplied filename.
function safeName(name) {
  return path.basename(String(name || '')).replace(/[/\\\0]/g, '_').trim() || 'upload.bin';
}

// Copy a list of image files into the hpappdir, never overwriting icon.png.
function deployInto(hpappdir, files) {
  let copied = 0;
  const skipped = [];
  for (const src of files) {
    const base = path.basename(src);
    if (base.toLowerCase() === 'icon.png') { skipped.push(base); continue; }
    if (!IMAGE_EXT.has(path.extname(base).toLowerCase())) { skipped.push(base); continue; }
    try {
      fs.copyFileSync(src, path.join(hpappdir, base));
      copied++;
    } catch (e) {
      skipped.push(base + ' (' + e.code + ')');
    }
  }
  return { copied, skipped };
}

//---------------- persisted root ----------------

// Remember the chosen Gallery root so a manual pick survives restarts.
function saveRoot(dir) {
  try { fs.writeFileSync(ROOT_FILE, JSON.stringify({ path: dir }, null, 2)); } catch {}
}
function loadSavedRoot() {
  try {
    const o = JSON.parse(fs.readFileSync(ROOT_FILE, 'utf8'));
    if (o && typeof o.path === 'string' && isDir(o.path)) return o.path;
  } catch {}
  return null;
}
// Set the active root, persist it, and re-point the hpappdir watcher.
function setGalleryRoot(dir) {
  galleryRoot = dir;
  if (dir) saveRoot(dir);
  watchHpapp();
  return dir;
}

//---------------- source thumbnails ----------------

// Browser-renderable image types we can serve straight from disk for previews.
const IMG_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.jfif': 'image/jpeg', '.png': 'image/png',
  '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
};
// Types most browsers can't render inline → render to a JPEG preview via Python instead.
const THUMB_RENDER_EXT = new Set(['.pdf', '.heic', '.heif', '.avif', '.tif', '.tiff']);
// Python that renders a PDF's first page (or an image) down to a small JPEG preview.
const THUMB_PY = [
  'import sys',
  'from PIL import Image',
  'try:',
  '    import pillow_heif',
  '    pillow_heif.register_heif_opener()',
  '    try:',
  '        pillow_heif.register_avif_opener()',
  '    except Exception:',
  '        pass',
  'except Exception:',
  '    pass',
  'src, dst = sys.argv[1], sys.argv[2]',
  'M = 200',
  "if src.lower().endswith('.pdf'):",
  '    import fitz',
  '    page = fitz.open(src)[0]',
  '    r = page.rect',
  '    s = M / (max(r.width, r.height) or 1)',
  '    pix = page.get_pixmap(matrix=fitz.Matrix(s, s), alpha=False)',
  "    im = Image.frombytes('RGB', (pix.width, pix.height), pix.samples)",
  'else:',
  "    im = Image.open(src).convert('RGB')",
  'im.thumbnail((M, M))',
  "im.save(dst, 'JPEG', quality=82)",
].join('\n');

const thumbJobs = new Map(); // dst -> in-flight render promise (coalesce duplicate requests)
function renderThumb(srcPath, dst) {
  return new Promise((resolve) => {
    const py = path.join(PROJECT_DIR, '.venv', 'bin', 'python');
    if (!fs.existsSync(py)) return resolve(null);          // no venv → client falls back to an icon
    const child = spawn(py, ['-c', THUMB_PY, srcPath, dst]);
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 && fs.existsSync(dst) ? dst : null));
  });
}
function ensureThumb(srcPath, dst) {
  if (fs.existsSync(dst)) return Promise.resolve(dst);
  if (thumbJobs.has(dst)) return thumbJobs.get(dst);
  const job = renderThumb(srcPath, dst);
  thumbJobs.set(dst, job);
  job.then(() => thumbJobs.delete(dst), () => thumbJobs.delete(dst));
  return job;
}

// HEIC/HEIF/AVIF are converted to JPG at upload time so the rest of the pipeline
// (thumbnails, Convert, Deploy, the calculator) only ever deals with standard images.
const HEIC_EXT = new Set(['.heic', '.heif', '.avif']);
const UPLOAD_CONV_PY = [
  'import sys',
  'from PIL import Image, ImageOps',
  'try:',
  '    import pillow_heif',
  '    pillow_heif.register_heif_opener()',
  '    try:',
  '        pillow_heif.register_avif_opener()',
  '    except Exception:',
  '        pass',
  'except Exception:',
  '    pass',
  'src, dst = sys.argv[1], sys.argv[2]',
  'im = ImageOps.exif_transpose(Image.open(src)).convert("RGB")',  // respect camera rotation
  "im.save(dst, 'JPEG', quality=90)",
].join('\n');
function convertImageToJpg(srcPath, dstPath) {
  return new Promise((resolve) => {
    const py = path.join(PROJECT_DIR, '.venv', 'bin', 'python');
    if (!fs.existsSync(py)) return resolve(false);          // no venv → caller keeps the original
    const child = spawn(py, ['-c', UPLOAD_CONV_PY, srcPath, dstPath]);
    child.on('error', () => resolve(false));
    child.on('close', (code) => resolve(code === 0 && fs.existsSync(dstPath)));
  });
}

//---------------- live push (SSE) + file watching ----------------

function sseSend(client, event, data) {
  try {
    client.write('event: ' + event + '\n');
    client.write('data: ' + JSON.stringify(data || {}) + '\n\n');
  } catch {}
}
function broadcast(event, data) {
  for (const c of sseClients) sseSend(c, event, data);
}

// Coalesce a burst of filesystem events into a single "things changed" push.
let changeTimer = null;
let pendingSource = null;
function notifyChange(source) {
  pendingSource = source;
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    broadcast('change', { source: pendingSource });
  }, 250);
}

function watchSafe(dir, label) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  try { return fs.watch(dir, () => notifyChange(label)); } catch { return null; }
}

// Re-point the watcher at the current root's Gallery.hpappdir when the root changes.
let hpappWatcher = null;
let hpappWatched = null;
function watchHpapp() {
  const dir = galleryRoot ? path.join(galleryRoot, 'Gallery.hpappdir') : null;
  if (dir === hpappWatched) return;
  if (hpappWatcher) { try { hpappWatcher.close(); } catch {} hpappWatcher = null; }
  hpappWatched = dir;
  if (dir && isDir(dir)) {
    try { hpappWatcher = fs.watch(dir, () => notifyChange('gallery')); } catch {}
  }
}

function startWatchers() {
  watchSafe(PDFS_DIR, 'pdfs');
  watchSafe(IMG_DIR, 'images');
  watchSafe(OUTPUT_DIR, 'output');
  watchHpapp();
}

//---------------- routes ----------------

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

function serveStatic(req, res, urlPath) {
  let rel = decodeURIComponent(urlPath.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, {
      'Content-Type': STATIC_TYPES[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store, must-revalidate',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = url.pathname;

  try {
    // ---- status: counts the panel displays ----
    if (route === '/api/status' && req.method === 'GET') {
      const info = galleryRoot ? rootInfo(galleryRoot) : null;
      return sendJSON(res, 200, {
        outputDir: OUTPUT_DIR,
        pdfsDir: PDFS_DIR,
        imagesDir: IMG_DIR,
        outputCount: listImages(OUTPUT_DIR).length,
        pdfsCount: listPdfs(PDFS_DIR).length,
        imagesCount: listSrcImages(IMG_DIR).length,
        sourcesCount: listPdfs(PDFS_DIR).length + listSrcImages(IMG_DIR).length,
        galleryRoot,
        gallery: info,
      });
    }

    // ---- live push stream: the panel subscribes and re-syncs on change ----
    if (route === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 3000\n\n');
      sseClients.add(res);
      sseSend(res, 'hello', { ok: true });
      const keepAlive = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
      req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
      return; // keep the connection open
    }

    // ---- thumbnail preview of an uploaded source (PDF first page, or the image itself) ----
    if (route === '/api/thumb' && req.method === 'GET') {
      const name = path.basename(decodeURIComponent(url.searchParams.get('name') || ''));
      const ext = path.extname(name).toLowerCase();
      if (ext !== '.pdf' && !SOURCE_IMAGE_EXT.has(ext)) { res.writeHead(404); res.end('not found'); return; }
      const baseDir = ext === '.pdf' ? PDFS_DIR : IMG_DIR;
      const srcPath = path.join(baseDir, name);
      if (!srcPath.startsWith(baseDir) || !fs.existsSync(srcPath)) { res.writeHead(404); res.end('not found'); return; }

      // Browser-friendly images stream straight from disk; everything else (PDF/HEIC/TIFF…)
      // is rendered to a small JPEG via Python and cached.
      if (!THUMB_RENDER_EXT.has(ext)) {
        return fs.readFile(srcPath, (err, data) => {
          if (err) { res.writeHead(404); res.end('not found'); return; }
          res.writeHead(200, { 'Content-Type': IMG_MIME[ext] || 'image/jpeg', 'Cache-Control': 'no-store' });
          res.end(data);
        });
      }
      let mtime = 0; try { mtime = Math.round(fs.statSync(srcPath).mtimeMs); } catch {}
      const safe = name.replace(/[^A-Za-z0-9._-]/g, '_');
      const dst = path.join(THUMBS_DIR, safe + '__' + mtime + '.jpg');
      // drop stale renders of this same source (older mtime) so the cache stays lean
      try { for (const f of fs.readdirSync(THUMBS_DIR)) if (f.startsWith(safe + '__') && f !== path.basename(dst)) fs.unlinkSync(path.join(THUMBS_DIR, f)); } catch {}
      const out = await ensureThumb(srcPath, dst);
      if (!out) { res.writeHead(415); res.end('no thumb'); return; }
      return fs.readFile(out, (err, data) => {
        if (err) { res.writeHead(404); res.end('not found'); return; }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
        res.end(data);
      });
    }

    // ---- auto-detect the Gallery project folder ----
    if (route === '/api/detect' && req.method === 'GET') {
      // Auto-sync passes no flag and keeps a still-valid current/manual pick;
      // the "Detect Gallery" button passes ?force=1 to actively re-choose the best match.
      const force = url.searchParams.get('force');
      const matches = detectRoots();
      const inMatches = galleryRoot && isDir(galleryRoot) && matches.some((m) => m.path === galleryRoot);
      if (matches.length && (force || !inMatches)) setGalleryRoot(matches[0].path);
      else watchHpapp();
      return sendJSON(res, 200, {
        matches: matches.map((m) => rootInfo(m.path)),
        selected: galleryRoot ? rootInfo(galleryRoot) : null,
      });
    }

    // ---- manually set / re-validate a root path ----
    if (route === '/api/set-root' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const dir = path.resolve(String(body.path || ''));
      if (!isDir(dir)) return sendJSON(res, 400, { error: 'Not a directory: ' + dir });
      setGalleryRoot(dir);
      return sendJSON(res, 200, { selected: rootInfo(dir) });
    }

    // ---- upload one source file: PDF -> pdfs/, image -> images/ ----
    if (route === '/api/upload' && req.method === 'POST') {
      const name = safeName(decodeURIComponent(req.headers['x-filename'] || ''));
      const ext = path.extname(name).toLowerCase();
      if (ext !== '.pdf' && !SOURCE_IMAGE_EXT.has(ext)) {
        return sendJSON(res, 400, { error: 'Only PDF or image (JPG/PNG/HEIC…) files are accepted: ' + name });
      }
      const buf = await readBody(req);
      const counts = () => ({ pdfsCount: listPdfs(PDFS_DIR).length, imagesCount: listSrcImages(IMG_DIR).length });

      if (ext === '.pdf') {
        fs.writeFileSync(path.join(PDFS_DIR, name), buf);
        return sendJSON(res, 200, { saved: name, kind: 'pdf', ...counts() });
      }

      // HEIC/HEIF/AVIF: transcode to JPG on the way in so everything downstream is standard.
      if (HEIC_EXT.has(ext)) {
        const stem = name.slice(0, -ext.length) || 'image';
        const tmp = path.join(os.tmpdir(), 'gw-upload-' + Date.now() + '-' + Math.random().toString(36).slice(2) + ext);
        fs.writeFileSync(tmp, buf);
        const dst = path.join(IMG_DIR, stem + '.jpg');
        const ok = await convertImageToJpg(tmp, dst);
        try { fs.unlinkSync(tmp); } catch {}
        if (ok) {
          return sendJSON(res, 200, { saved: stem + '.jpg', from: name, kind: 'image', converted: true, ...counts() });
        }
        // conversion unavailable/failed — keep the original so nothing is lost (Convert can still handle it)
        fs.writeFileSync(path.join(IMG_DIR, name), buf);
        return sendJSON(res, 200, { saved: name, kind: 'image', converted: false, ...counts() });
      }

      fs.writeFileSync(path.join(IMG_DIR, name), buf);
      return sendJSON(res, 200, { saved: name, kind: 'image', ...counts() });
    }

    // ---- list uploaded sources (PDFs + images), in the saved/manual order ----
    if (route === '/api/sources' && req.method === 'GET') {
      return sendJSON(res, 200, { files: listSourcesOrdered() });
    }

    // ---- set the manual order of source files (drag-to-reorder) ----
    if (route === '/api/reorder' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const requested = Array.isArray(body.order) ? body.order.map((n) => safeName(n)) : [];
      const actual = new Set([...listPdfs(PDFS_DIR), ...listSrcImages(IMG_DIR)]);
      const cleaned = [];
      for (const n of requested) if (actual.has(n) && !cleaned.includes(n)) cleaned.push(n);
      for (const n of actual) if (!cleaned.includes(n)) cleaned.push(n); // safety: append any missed
      saveOrder(cleaned);
      return sendJSON(res, 200, { files: listSourcesOrdered() });
    }

    // ---- delete one uploaded source (PDF or image), found by name ----
    if (route === '/api/delete-source' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}');
      const name = safeName(body.name || '');
      const ext = path.extname(name).toLowerCase();
      const dir = ext === '.pdf' ? PDFS_DIR : IMG_DIR;
      const fp = path.join(dir, name);
      if (!fp.startsWith(dir) || !fs.existsSync(fp)) {
        return sendJSON(res, 400, { error: 'File not found: ' + name });
      }
      fs.unlinkSync(fp);
      return sendJSON(res, 200, { removed: name });
    }

    // ---- clear all uploaded sources (pdfs/ + images/) ----
    if (route === '/api/clear-sources' && req.method === 'POST') {
      let removed = 0;
      for (const f of listPdfs(PDFS_DIR)) { fs.unlinkSync(path.join(PDFS_DIR, f)); removed++; }
      for (const f of listSrcImages(IMG_DIR)) { fs.unlinkSync(path.join(IMG_DIR, f)); removed++; }
      saveOrder([]);
      return sendJSON(res, 200, { removed });
    }

    // ---- convert: run pdf_to_png_pages.py (pdfs/ + images/ -> output/) ----
    if (route === '/api/convert' && req.method === 'POST') {
      if (converting) return sendJSON(res, 409, { error: 'A conversion is already running.' });
      const py = path.join(PROJECT_DIR, '.venv', 'bin', 'python');
      const script = path.join(PROJECT_DIR, 'pdf_to_png_pages.py');
      if (!fs.existsSync(py)) return sendJSON(res, 400, { error: 'venv Python not found at ' + py });
      if (!fs.existsSync(script)) return sendJSON(res, 400, { error: 'Script not found: ' + script });
      if (!listPdfs(PDFS_DIR).length && !listSrcImages(IMG_DIR).length) {
        return sendJSON(res, 400, { error: 'No PDFs or images to convert. Upload a PDF or image first.' });
      }

      converting = true;
      const startedAt = Date.now();
      broadcast('convert-start', {});
      const child = spawn(py, [script], { cwd: PROJECT_DIR });
      let buf = '';
      let lineBuf = '';
      let pages = 0;
      const grab = (d) => { buf += d.toString(); if (buf.length > 20000) buf = buf.slice(-20000); };
      // The converter prints one output path per page/image — count them and push live progress.
      child.stdout.on('data', (d) => {
        grab(d);
        lineBuf += d.toString();
        const parts = lineBuf.split('\n');
        lineBuf = parts.pop();
        for (const ln of parts) {
          if (ln.trim().toLowerCase().endsWith('.jpg')) {
            pages++;
            broadcast('convert-progress', { count: pages, name: path.basename(ln.trim()) });
          }
        }
      });
      child.stderr.on('data', grab);

      let done = false;
      const finish = (code, errMsg) => {
        if (done) return;
        done = true; converting = false;
        const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
        const tail = buf.trim().split('\n').slice(-12).join('\n');
        const outputCount = listImages(OUTPUT_DIR).length;
        broadcast('convert-done', { ok: code === 0 && !errMsg, outputCount, seconds });
        if (errMsg) return sendJSON(res, 500, { ok: false, error: errMsg, log: tail });
        sendJSON(res, code === 0 ? 200 : 500, {
          ok: code === 0,
          code,
          seconds,
          outputCount,
          log: tail,
        });
      };
      child.on('error', (e) => finish(-1, 'Failed to start conversion: ' + e.message));
      child.on('close', (code) => finish(code));
      return;
    }

    // ---- calculator / Connectivity Kit status ----
    if (route === '/api/calc-status' && req.method === 'GET') {
      const usb = calcOnUsb();
      return sendJSON(res, 200, {
        kitInstalled: kitInstalled(),
        kitRunning: kitRunning(),
        calcConnected: usb.connected,
        calcDetail: usb.detail,
      });
    }

    // ---- send: run the Documents→search pipeline and set up the manual drop ----
    // NOTE: the final drag is NOT automated. macOS (this version) blocks synthetic
    // drag-and-drop — even a CGEvent/cliclick drag can't move a window, let alone a
    // folder into the Java-based Kit — so the one-motion drop is left to the user.
    if (route === '/api/send-to-calc' && req.method === 'POST') {
      if (!kitInstalled()) return sendJSON(res, 400, { error: 'HP Connectivity Kit is not installed in /Applications.' });

      // The correct folder is the one with a Finder color tag; fall back to the
      // most-populated detected folder if nothing is tagged.
      let hpappdir = taggedGallery();
      const tagged = !!hpappdir;
      if (!hpappdir) {
        const target = bestGalleryForSend();
        if (target) hpappdir = path.join(target, 'Gallery.hpappdir');
      }
      if (!hpappdir || !isDir(hpappdir)) {
        return sendJSON(res, 400, { error: 'No Gallery folder detected. Tag the right Gallery.hpappdir or run Auto-Detect.' });
      }
      const images = listImages(hpappdir).filter((f) => f.toLowerCase() !== 'icon.png').length;
      if (!images) return sendJSON(res, 400, { error: 'The Gallery folder has no images yet — Deploy first.' });
      const color = tagged ? tagColor(hpappdir) : null;

      // Two-phase so a *cold-launching* Kit can't steal focus mid-typing:
      // 1) Do the Finder search FIRST, while nothing else is launching, and don't type
      //    until Finder is verified frontmost. 2) THEN launch + place the Kit.
      const finderScript =
        'set SW to 1440\n' +
        'set SH to 900\n' +
        'try\n' +
        '  tell application "Finder" to set dB to bounds of window of desktop\n' +
        '  set SW to item 3 of dB\n' +
        '  set SH to item 4 of dB\n' +
        'end try\n' +
        'set halfW to SW div 2\n' +
        'set topY to 40\n' +
        'set botY to SH - 30\n' +
        'tell application "Finder"\n' +
        '  activate\n' +
        '  if (count of windows) is 0 then make new Finder window\n' +
        '  set target of front window to (path to documents folder)\n' +
        '  try\n    set current view of front window to list view\n  end try\n' +
        'end tell\n' +
        // make sure Finder is truly frontmost before keystrokes land anywhere else
        'tell application "System Events"\n' +
        '  set n to 0\n' +
        '  repeat until (frontmost of process "Finder") or n > 25\n' +
        '    tell application "Finder" to activate\n' +
        '    delay 0.1\n' +
        '    set n to n + 1\n' +
        '  end repeat\n' +
        '  delay 0.2\n' +
        '  keystroke "f" using command down\n' +
        '  delay 0.7\n' +
        '  keystroke "Gallery.hpappdir"\n' +
        '  delay 1.0\n' +
        'end tell\n' +
        'try\n  tell application "Finder" to set bounds of front window to {0, topY, halfW, botY}\nend try\n' +
        'return (SW as text) & "," & (SH as text)';
      const rf = spawnSync('osascript', ['-e', finderScript], { encoding: 'utf8', timeout: 15000 });
      const permIssue = rf.status !== 0;

      // Now bring up the Connectivity Kit (after typing, so it can't grab focus from Finder),
      // then place it on the right half next to Finder. Best-effort / non-fatal.
      spawnSync('open', ['-a', KIT_APP]);
      let SW = 1440, SH = 900;
      const dims = (rf.stdout || '').trim().match(/^(\d+)\s*,\s*(\d+)/);
      if (dims) { SW = parseInt(dims[1], 10); SH = parseInt(dims[2], 10); }
      const halfW = Math.floor(SW / 2), topY = 40, botY = SH - 30;
      const kitScript =
        'set halfW to ' + halfW + '\nset topY to ' + topY + '\nset botY to ' + botY + '\nset SW to ' + SW + '\n' +
        'try\n' +
        '  with timeout of 12 seconds\n' +
        '    tell application "System Events"\n' +
        '      repeat until exists (window 1 of process "HP Connectivity Kit")\n        delay 0.2\n      end repeat\n' +
        '      tell process "HP Connectivity Kit"\n' +
        '        set position of front window to {halfW, topY}\n' +
        '        try\n          set size of front window to {SW - halfW, botY - topY}\n        end try\n' +
        '      end tell\n' +
        '    end tell\n' +
        '  end timeout\n' +
        'end try';
      spawnSync('osascript', ['-e', kitScript], { encoding: 'utf8', timeout: 16000 });

      const which = color ? `the ${color}‑tagged ` : (tagged ? 'the tagged ' : 'the ');
      return sendJSON(res, 200, {
        ok: true,
        method: 'assisted',
        target: hpappdir,
        images,
        tagged,
        tagColor: color,
        calc: calcOnUsb(),
        permIssue,
        next: `Documents is open and searched for "Gallery.hpappdir". Drag ${which}Gallery.hpappdir folder` +
          (color ? ` (the one with the ${color} dot)` : '') +
          ' onto the HP Prime in the Connectivity Kit’s Application Library to finish.' +
          (permIssue ? ' (If the search bar didn’t fill in, grant Accessibility permission to your terminal app.)' : ''),
      });
    }

    // ---- clean: rm -rf output/ + pdfs/ + images/, recreate empty ----
    if (route === '/api/clean' && req.method === 'POST') {
      resetDir(OUTPUT_DIR);
      resetDir(PDFS_DIR);
      resetDir(IMG_DIR);
      saveOrder([]);
      // Also strip every image from the Gallery app folder (keep icon.png + the app files).
      let galleryRemoved = 0;
      const root = ensureGalleryRoot();
      const hpappdir = root ? path.join(root, 'Gallery.hpappdir') : null;
      if (hpappdir && isDir(hpappdir)) {
        for (const entry of fs.readdirSync(hpappdir)) {
          if (GALLERY_KEEP.has(entry)) continue;
          try { fs.rmSync(path.join(hpappdir, entry), { recursive: true, force: true }); galleryRemoved++; } catch { /* ignore */ }
        }
      }
      const tail = hpappdir && isDir(hpappdir)
        ? ` and removed ${galleryRemoved} image(s) from the Gallery`
        : ' (no Gallery folder detected to clean)';
      return sendJSON(res, 200, { ok: true, galleryRemoved, message: `Reset output/, pdfs/ and images/${tail}.` });
    }

    // ---- clear-output: rm -rf output/, recreate empty ----
    if (route === '/api/clear-output' && req.method === 'POST') {
      resetDir(OUTPUT_DIR);
      return sendJSON(res, 200, { ok: true, message: 'Reset output/ to empty.' });
    }

    // ---- clean-gallery: keep only the 4 app files; auto-detect the folder ----
    if (route === '/api/clean-gallery' && req.method === 'POST') {
      const root = ensureGalleryRoot();
      if (!root) return sendJSON(res, 400, { error: 'No Gallery folder detected. Run Auto-Detect first.' });
      const hpappdir = path.join(root, 'Gallery.hpappdir');
      if (!isDir(hpappdir)) return sendJSON(res, 400, { error: 'Gallery.hpappdir not found under ' + root });
      let removed = 0;
      const removedNames = [];
      for (const entry of fs.readdirSync(hpappdir)) {
        if (GALLERY_KEEP.has(entry)) continue;
        try {
          fs.rmSync(path.join(hpappdir, entry), { recursive: true, force: true });
          removed++; removedNames.push(entry);
        } catch { /* ignore */ }
      }
      return sendJSON(res, 200, {
        ok: true, root, hpappdir, removed,
        sample: removedNames.slice(0, 6),
        kept: [...GALLERY_KEEP],
        hpappdirImages: listImages(hpappdir).filter((f) => f.toLowerCase() !== 'icon.png').length,
      });
    }

    // ---- deploy converted images into Gallery.hpappdir ----
    if (route === '/api/deploy' && req.method === 'POST') {
      const root = ensureGalleryRoot();
      if (!root) return sendJSON(res, 400, { error: 'No Gallery folder detected. Run Auto-Detect first.' });
      const hpappdir = path.join(root, 'Gallery.hpappdir');
      if (!isDir(hpappdir)) return sendJSON(res, 400, { error: 'Gallery.hpappdir not found under ' + root });

      const files = listImages(OUTPUT_DIR).map((f) => path.join(OUTPUT_DIR, f));
      if (!files.length) return sendJSON(res, 400, { error: 'No images in output/ to deploy. Convert your PDFs first (make run).' });

      const result = deployInto(hpappdir, files);
      return sendJSON(res, 200, {
        target: hpappdir,
        attempted: files.length,
        copied: result.copied,
        skipped: result.skipped,
        hpappdirImages: listImages(hpappdir).filter((f) => f.toLowerCase() !== 'icon.png').length,
      });
    }

    // ---- static files / index ----
    if (req.method === 'GET') return serveStatic(req, res, route);

    res.writeHead(404); res.end('not found');
  } catch (err) {
    sendJSON(res, 500, { error: String(err && err.message || err) });
  }
});

// Restore the last chosen Gallery root (if still valid), then watch folders for live push.
{
  const saved = loadSavedRoot();
  if (saved) galleryRoot = saved;
}
startWatchers();

server.listen(PORT, () => {
  console.log('\n  Gallery Web Control Panel');
  console.log('  ─────────────────────────');
  console.log('  Open:        http://localhost:' + PORT);
  console.log('  Project dir: ' + PROJECT_DIR);
  console.log('  Output dir:  ' + OUTPUT_DIR + '  (' + listImages(OUTPUT_DIR).length + ' images)');
  console.log('  PDFs dir:    ' + PDFS_DIR + '  (' + listPdfs(PDFS_DIR).length + ' pdfs)');
  console.log('  Images dir:  ' + IMG_DIR + '  (' + listSrcImages(IMG_DIR).length + ' images)');
  console.log('\n  Press Ctrl+C to stop.\n');
});

// Fail gracefully instead of dumping a stack trace when the port is taken.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error('\n  ⚠️  Port ' + PORT + ' is already in use (the loader may already be running).');
    console.error('  Open http://localhost:' + PORT + ', or free the port and retry:');
    console.error('      lsof -ti tcp:' + PORT + ' | xargs kill -9');
    console.error('  Or use another port:  PORT=4174 make web\n');
    process.exit(1);
  }
  console.error('Server error:', err.message);
  process.exit(1);
});
