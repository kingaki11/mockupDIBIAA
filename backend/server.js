// Server-side logo background removal + vector tracing API.
// Background removal is entirely our own: the same colour-distance mask
// pipeline that drives tracing (traceMask.js) also produces the cutout, so
// there is no external API, no key, no per-image cost and no ML model to
// download on cold start. It handles any background colour, not just white.

const fs = require('fs');
const path = require('path');
const express = require('express');
const cors = require('cors');
const compression = require('compression');
const multer = require('multer');
const potrace = require('potrace');
const Jimp = require('jimp');
const catalogStore = require('./catalog');
const { potraceSvgToEps } = require('./svgToEps');
const { splitCompoundPaths } = require('./splitPaths');
const { buildTraceMask, grayscaleForTrace, grayscaleFromAlpha } = require('./traceMask');
const {
    DEFAULTS: VECTORIZE_DEFAULTS,
    DEFAULT_MAX_EDGE,
    parseVectorizeOptions,
    parseBool,
    clampInt,
    vectorizeToSvg,
    vectorizeHealth,
} = require('./vectorize');
const aiEnhance = require('./aiEnhance');
const usage = require('./usage');

// Tunable via Railway env vars; see .env.example.
const MAX_UPLOAD_MB = clampInt(process.env.MAX_UPLOAD_MB, 1, 64, 15);
const VTRACER_TIMEOUT_MS = clampInt(process.env.VTRACER_TIMEOUT_MS, 1000, 300000, 30000);
const VTRACER_MAX_EDGE = clampInt(process.env.VTRACER_MAX_EDGE, 200, 4000, DEFAULT_MAX_EDGE);
const OPENAI_TIMEOUT_MS = clampInt(process.env.OPENAI_TIMEOUT_MS, 5000, 600000, 120000);

const app = express();
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: MAX_UPLOAD_MB * 1024 * 1024 },
});

// Allow the deployed frontend (and local dev) to call this API cross-origin.
// Set ALLOWED_ORIGIN in Railway env vars to your Vercel URL, e.g.
// https://mockup-dibiaa.vercel.app — comma-separate multiple origins.
const allowedOrigins = (process.env.ALLOWED_ORIGIN || '*')
    .split(',')
    .map((o) => o.trim());

app.use(cors({
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
}));

// Traced SVG is highly repetitive text, so it gzips by roughly 10:1. That is the
// difference between a photo conversion sending ~9.5MB and ~1MB over the wire.
app.use(compression());

// ── The website itself, when this server is deployed from the whole repository ──
//
// On Railway only the backend/ folder is deployed, so the site's files are not
// here and '/' answers as it always has. On a host that deploys the whole repo
// (Hostinger), the same process also serves the site, so one Node app is the
// complete product. Only the site's own files are exposed — never backend/ source,
// node_modules or the data folder.
const SITE_DIR = path.join(__dirname, '..');
const SITE_INDEX = path.join(SITE_DIR, 'index.html');
const SERVES_SITE = fs.existsSync(SITE_INDEX);
const SITE_FILES = new Set(['/index.html', '/boxscript.js', '/admin.js', '/mockup.js', '/report.js', '/boxstyles.css']);

if (SERVES_SITE) {
    // Tell the page where its API is. Empty means "this same server"; set
    // PUBLIC_API_BASE to point a Hostinger-served site at another API instead
    // (for example Railway, while the data still lives there).
    const apiBase = String(process.env.PUBLIC_API_BASE || '').replace(/\/+$/, '');
    const flag = `<script>window.__API_BASE__=${JSON.stringify(apiBase)};</script>\n    `;
    const sendIndex = (req, res) => {
        const html = fs.readFileSync(SITE_INDEX, 'utf8')
            .replace('<script src="boxscript.js"></script>', flag + '<script src="boxscript.js"></script>');
        res.type('html').send(html);
    };
    app.get('/', sendIndex);
    app.get('/index.html', sendIndex);
    app.get(/^\/(boxscript|admin|mockup|report)\.js$|^\/boxstyles\.css$/, (req, res) => {
        if (!SITE_FILES.has(req.path)) return res.sendStatus(404);
        res.sendFile(path.join(SITE_DIR, req.path));
    });
    app.use('/metallic', express.static(path.join(SITE_DIR, 'metallic'), { dotfiles: 'ignore', index: false }));
} else {
    app.get('/', (req, res) => {
        res.json({ status: 'ok', service: 'mockupdibiaa-backend' });
    });
}

app.get('/health', (req, res) => {
    res.json({ status: 'ok' });
});

// ── Admin dashboard: catalog (box type/style/color, printing colors, mockup images) ──
// Additive to the frontend's static hardcoded catalog — never touches it. Dashboard
// creates new combos here; the frontend merges them in at runtime via GET /catalog.

function slugify(label) {
    return String(label).toLowerCase().trim().replace(/[^a-z0-9]+/g, '');
}

function requireAdmin(req, res, next) {
    const provided = req.header('x-admin-password') || '';
    const expected = process.env.ADMIN_PASSWORD || '';
    if (!expected || provided !== expected) {
        return res.status(401).json({ error: 'Invalid or missing admin password.' });
    }
    next();
}

// Storage is asynchronous (it may be a database), and Express 4 does not catch a
// rejected promise from a handler — the request would just hang. This turns any
// failure into a 500 instead.
const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch((err) => {
    if (err && err.code === 'EBADKEY') return res.status(400).json({ error: 'Invalid path.' });
    console.error('Storage error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Server error.', detail: err && err.message });
});

// Sends a stored image, typed from its key's extension.
async function sendStored(res, key, notFound) {
    const data = await catalogStore.getFile(key);
    if (!data) return res.status(404).json({ error: notFound });
    res.type(catalogStore.mimeFor(key)).send(data);
}

app.get('/admin/verify', requireAdmin, (req, res) => {
    res.json({ ok: true });
});

// ── Usage report: what gets counted, and the summary the Report tab reads ──

// A random id the browser keeps in localStorage, so the report can say how many
// different browsers used the tool. It identifies nobody; everyone shares one
// password, so there is no person to attach it to.
function clientIdOf(req) {
    const id = String(req.header('x-client-id') || '');
    return /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : null;
}

// Counting must never cost anyone their conversion or download, so a failed
// write is logged and otherwise ignored.
function recordUsage(evt) {
    catalogStore.recordEvent(evt).catch((err) => console.warn('Usage event not recorded:', err.message));
}

// Only short strings and numbers are kept from what the browser sends.
function cleanDetail(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const out = {};
    for (const [k, v] of Object.entries(raw).slice(0, 10)) {
        if (!/^[A-Za-z]{1,24}$/.test(k)) continue;
        if (typeof v === 'string' && v.trim()) out[k] = v.trim().slice(0, 120);
        else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return Object.keys(out).length ? out : null;
}

// Logo conversions are counted where they happen (/api/convert/svg). These are
// the actions that finish in the browser.
const BROWSER_EVENTS = new Set(['mockup', 'download', 'login']);

app.post('/api/track', requireAdmin, express.json({ limit: '4kb' }), (req, res) => {
    const { kind, detail } = req.body || {};
    if (!BROWSER_EVENTS.has(kind)) return res.status(400).json({ error: 'Unknown event.' });
    recordUsage({ kind, client: clientIdOf(req), detail: cleanDetail(detail) });
    res.status(204).end();
});

app.get('/admin/usage', requireAdmin, ah(async (req, res) => {
    const now = Date.now();
    const range = usage.parseRange(req.query.range);
    const tz = usage.parseTzOffset(req.query.tz);
    const trackingSince = await catalogStore.firstEventAt();
    const win = usage.resolveWindow(range, now, tz, trackingSince);
    const events = await catalogStore.listEvents(win.from, win.to);
    res.json({ ...usage.summarize(events, win, now), trackingSince });
}));

// Public: frontend fetches this at load to merge admin-added entries into its dropdowns.
app.get('/catalog', ah(async (req, res) => {
    res.json(await catalogStore.readCatalog());
}));

// Public: serves the mockup/die images the dashboard uploaded.
app.get('/images/:type/:style/:color/:kind', ah(async (req, res) => {
    const { type, style, color, kind } = req.params;
    if (kind !== 'mockup' && kind !== 'die') {
        return res.status(400).json({ error: 'kind must be "mockup" or "die".' });
    }
    await sendStored(res, catalogStore.comboKey(type, style, color, kind), 'Image not found.');
}));

// Add (or update) a printing color available in the customer form's dropdown.
app.post('/admin/printing-color', requireAdmin, express.json(), ah(async (req, res) => {
    const { label, hex } = req.body || {};
    if (!label || !hex) {
        return res.status(400).json({ error: 'label and hex are required.' });
    }
    if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
        return res.status(400).json({ error: 'hex must look like #RRGGBB.' });
    }
    const key = slugify(label);
    const catalog = await catalogStore.readCatalog();
    catalog.printingColors[key] = { label: String(label).trim(), hex };
    await catalogStore.writeCatalog(catalog);
    res.json(catalog);
}));

// Save where the logo should sit for a given box combo — separately for the
// "mockup" (often a lifestyle photo where the product isn't centered in the
// frame) and the "die" (flat template) canvases. x/y are fractions (0-1) of
// that canvas's width/height. Works for both dashboard-added combos AND the
// frontend's static hardcoded combos — this endpoint doesn't care where the
// combo's images actually live, it just keys positions by type|style|color.
app.post('/admin/logo-position', requireAdmin, express.json(), ah(async (req, res) => {
    const { type, style, color, mockup, die } = req.body || {};
    if (!type || !style || !color) {
        return res.status(400).json({ error: 'type, style and color are required.' });
    }
    const isFrac = (v) => typeof v === 'number' && v >= 0 && v <= 1;
    if (mockup && (!isFrac(mockup.x) || !isFrac(mockup.y))) {
        return res.status(400).json({ error: 'mockup.x/mockup.y must be numbers between 0 and 1.' });
    }
    if (die && (!isFrac(die.x) || !isFrac(die.y))) {
        return res.status(400).json({ error: 'die.x/die.y must be numbers between 0 and 1.' });
    }

    const key = `${type}|${style}|${color}`;
    const catalog = await catalogStore.readCatalog();
    const existing = catalog.logoPositions[key] || {};
    catalog.logoPositions[key] = {
        mockup: mockup ? { x: mockup.x, y: mockup.y } : existing.mockup,
        die: die ? { x: die.x, y: die.y } : existing.die,
    };
    await catalogStore.writeCatalog(catalog);
    res.json(catalog);
}));

app.delete('/admin/printing-color/:key', requireAdmin, ah(async (req, res) => {
    const catalog = await catalogStore.readCatalog();
    delete catalog.printingColors[req.params.key];
    await catalogStore.writeCatalog(catalog);
    res.json(catalog);
}));

// Create (or replace) a box type/style/color combo: saves the two uploaded images
// and registers the combo + dimensions so the customer form can offer it.
app.post(
    '/admin/mockup',
    requireAdmin,
    upload.fields([{ name: 'mockupImage', maxCount: 1 }, { name: 'dieImage', maxCount: 1 }]),
    async (req, res) => {
        const { typeLabel, styleLabel, colorLabel, dimensions } = req.body || {};
        const mockupFile = req.files && req.files.mockupImage && req.files.mockupImage[0];
        const dieFile = req.files && req.files.dieImage && req.files.dieImage[0];

        if (!typeLabel || !styleLabel || !colorLabel) {
            return res.status(400).json({ error: 'typeLabel, styleLabel and colorLabel are required.' });
        }
        if (!mockupFile || !dieFile) {
            return res.status(400).json({ error: 'Both mockupImage and dieImage files are required.' });
        }
        if (mockupFile.mimetype !== 'image/png' || dieFile.mimetype !== 'image/png') {
            return res.status(400).json({ error: 'Both images must be PNG files.' });
        }

        const type = slugify(typeLabel);
        const style = slugify(styleLabel);
        const color = slugify(colorLabel);

        try {
            await catalogStore.putFile(catalogStore.comboKey(type, style, color, 'mockup'), mockupFile.buffer);
            await catalogStore.putFile(catalogStore.comboKey(type, style, color, 'die'), dieFile.buffer);

            const catalog = await catalogStore.readCatalog();
            catalog.types[type] = { label: String(typeLabel).trim() };
            catalog.styles[style] = { label: String(styleLabel).trim() };
            catalog.colors[color] = { label: String(colorLabel).trim() };

            const existing = catalog.combos.find((c) => c.type === type && c.style === style && c.color === color);
            if (existing) {
                existing.dimensions = dimensions || existing.dimensions || '';
            } else {
                catalog.combos.push({ type, style, color, dimensions: dimensions || '' });
            }
            await catalogStore.writeCatalog(catalog);
            res.json(catalog);
        } catch (err) {
            console.error('Failed to save mockup combo:', err);
            res.status(500).json({ error: 'Failed to save mockup combo.', detail: err.message });
        }
    }
);

// Removes a dashboard-added combo and its images (mistakes/test entries), plus
// any type/style/color label left with no remaining combo using it.
app.delete('/admin/mockup/:type/:style/:color', requireAdmin, ah(async (req, res) => {
    const { type, style, color } = req.params;
    const catalog = await catalogStore.readCatalog();
    catalog.combos = catalog.combos.filter((c) => !(c.type === type && c.style === style && c.color === color));

    if (!catalog.combos.some((c) => c.type === type)) delete catalog.types[type];
    if (!catalog.combos.some((c) => c.style === style)) delete catalog.styles[style];
    if (!catalog.combos.some((c) => c.color === color)) delete catalog.colors[color];

    await catalogStore.writeCatalog(catalog);
    await catalogStore.deletePrefix(catalogStore.comboPrefix(type, style, color));
    res.json(catalog);
}));

// POST /remove-bg  (multipart/form-data, field name "logo")
// Returns the cutout as a PNG with transparent background.
app.post('/remove-bg', upload.single('logo'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded. Send it as multipart/form-data field "logo".' });
    }
    if (!ACCEPTED_IMAGE_TYPES.has(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only PNG, JPG or WEBP files are accepted.' });
    }

    try {
        const outputBuffer = await cutoutToPng(req.file.buffer);
        res.set('Content-Type', 'image/png');
        res.send(outputBuffer);
    } catch (err) {
        console.error('Background removal failed:', err);
        res.status(500).json({ error: 'Background removal failed.', detail: err.message });
    }
});

// POST /convert-logo  (multipart/form-data, field "logo" = PNG or JPG, protected)
// Vector-traces the raster logo into real vector paths and returns both an SVG
// and an EPS — both open directly in CorelDRAW (File > Open), which can then
// Save As .cdr. A true .cdr can't be written outside CorelDRAW itself, so this
// is the honest closest equivalent, not a fake ".cdr" file.
//
// "simple" = one flat fill color (best for normal logos — matches how the
// rest of this app already treats logos as one printing color).
// "detailed" = multiple tonal layers of the same color (for logos with
// shading/gradients) — EPS has no native alpha, so layers are approximated
// by lightening the fill toward white rather than true transparency.
// Trace settings, chosen by measuring output against a known-good reference
// rather than by eye. Resolution is the lever that actually matters: at 2400px
// the traced shape sits within ~2% of the original artwork, versus ~4% at
// 1600px. Going higher is worse, not better — upscaling smears the edges and
// the trace then follows the smear.
const MAX_DETAIL_TRACE_OPTIONS = {
    background: 'transparent',
    threshold: potrace.Potrace.THRESHOLD_AUTO,
    // Measured against a known-good reference: these reproduce the artwork most
    // faithfully. turdSize 2 at this resolution drops JPEG speckle without
    // touching real detail; a tighter optTolerance just chases compression
    // ringing and makes edges ragged.
    turdSize: 2,
    optTolerance: 0.2,
    alphaMax: 1,
};


// Potrace assumes the shape is DARK on a LIGHT ground. A logo that's light on a
// dark ground (gold/white on black, etc.) would otherwise trace the *background*
// and knock the logo out as holes — a solid rectangle with the logo missing.
// It also works off the raw pixel grid, so a small source yields blobby curves
// on fine detail (small taglines, thin strokes); upscaling first fixes that.
const TRACE_MIN_LONG_EDGE = 1000;
const TRACE_MAX_LONG_EDGE = 3000;



// Most logos arrive as JPGs. Rejecting them was the root cause of "the
// background isn't cleared": the frontend fell back to its white-only
// flood-fill, left a coloured rectangle opaque, and the recolour pass then
// painted that whole rectangle in the printing colour.
const ACCEPTED_IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

// Longest edge we cut out at. The mask work is O(pixels), and a logo placed on
// a box never needs more resolution than this.
const CUTOUT_MAX_LONG_EDGE = 2000;

// Writes the artwork mask into the ORIGINAL image's alpha channel, so the logo
// keeps its own colours (the "None" printing colour shows the artwork as-is)
// while the background becomes fully transparent.
//
// The feather is deliberately inward-only: giving a *background* pixel partial
// alpha would leave a fringe of background colour around the logo, which is
// exactly the halo we are trying to get rid of. So background pixels go hard to
// zero, and only artwork pixels on the outline are softened, by their own 3x3
// coverage. That keeps edges smooth without importing any background colour.
function applyMaskAsAlpha(image, mask) {
    const { width: w, height: h, data } = image.bitmap;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const i = p * 4;
            if (!mask[p]) { data[i + 3] = 0; continue; }

            let covered = 0;
            let counted = 0;
            for (let dy = -1; dy <= 1; dy++) {
                const yy = y + dy;
                if (yy < 0 || yy >= h) continue;
                for (let dx = -1; dx <= 1; dx++) {
                    const xx = x + dx;
                    if (xx < 0 || xx >= w) continue;
                    counted++;
                    if (mask[yy * w + xx]) covered++;
                }
            }
            // +0.35 bias so only genuinely thin outline pixels lose opacity;
            // a stroke's own body stays fully solid.
            const coverage = counted ? covered / counted : 1;
            data[i + 3] = Math.round(Math.min(1, coverage + 0.35) * 255);
        }
    }
    return image;
}

// Safety net for when the mask pipeline bails out (artwork bleeding to every
// edge, so "the border is background" no longer holds): flood-fill inward from
// the border, clearing whatever matches the border's own colour. Unlike the old
// client-side fallback this is keyed to the sampled colour, not to white, so it
// still works on dark or coloured backgrounds.
function floodFillBackgroundAlpha(image) {
    const { width: w, height: h, data } = image.bitmap;
    const rs = [], gs = [], bs = [];
    const sample = (x, y) => {
        const i = (y * w + x) * 4;
        rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
    };
    for (let x = 0; x < w; x++) { sample(x, 0); sample(x, h - 1); }
    for (let y = 0; y < h; y++) { sample(0, y); sample(w - 1, y); }
    const median = (arr) => { arr.sort((a, b) => a - b); return arr[arr.length >> 1]; };
    const br = median(rs), bgc = median(gs), bb = median(bs);

    const TOLERANCE = 70 * 70; // squared per-pixel colour distance
    const total = w * h;
    const visited = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0, tail = 0;

    const enqueue = (pos) => { if (!visited[pos]) { visited[pos] = 1; queue[tail++] = pos; } };
    for (let x = 0; x < w; x++) { enqueue(x); enqueue((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { enqueue(y * w); enqueue(y * w + w - 1); }

    while (head < tail) {
        const pos = queue[head++];
        const i = pos * 4;
        const dr = data[i] - br, dg = data[i + 1] - bgc, db = data[i + 2] - bb;
        if (data[i + 3] > 0 && dr * dr + dg * dg + db * db > TOLERANCE) continue;
        data[i + 3] = 0;
        const x = pos % w, y = (pos / w) | 0;
        if (x > 0) enqueue(pos - 1);
        if (x < w - 1) enqueue(pos + 1);
        if (y > 0) enqueue(pos - w);
        if (y < h - 1) enqueue(pos + w);
    }
    return image;
}

// Forces every visible pixel to pure black while leaving alpha untouched.
//
// The prompt already asks for flat black, but a generative model is not a
// guarantee — it sometimes returns the original gold, or black with a faint
// metallic sheen. Alpha carries the shape, so overwriting only the colour
// channels turns whatever came back into a solid black version of exactly that
// shape, with anti-aliased edges intact. That makes black output certain rather
// than likely, and it is what single-colour box printing needs.
async function forceBlack(buffer) {
    const image = await Jimp.read(buffer);
    const { data } = image.bitmap;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
    }
    return image.getBufferAsync(Jimp.MIME_PNG);
}

// Recolours every visible pixel black, leaving alpha alone. Asking for the AI
// pass is a request for black print-ready artwork, and that has to hold even when
// the redraw was rejected or skipped — blackening the traced original keeps the
// promise without reintroducing the risk, since nothing is reinterpreted, only
// recoloured.
function blackenVisible(image) {
    const { data } = image.bitmap;
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] === 0) continue;
        data[i] = 0; data[i + 1] = 0; data[i + 2] = 0;
    }
    return image;
}

// True when the image already carries a real alpha channel — an AI redraw always
// does. Such an image needs no background detection at all: transparency IS the
// answer, and running colour-distance masking over it can only damage it.
function hasUsableAlpha(image) {
    const { width: w, height: h, data } = image.bitmap;
    const total = w * h;
    let transparent = 0;
    for (let p = 0; p < total; p++) if (data[p * 4 + 3] < 128) transparent++;
    return transparent / total >= 0.05;
}

// True when the visible artwork is effectively one colour, which decides the
// tracer. A single-colour image belongs to potrace: it fits one path with proper
// curve optimisation, whereas VTracer's colour clustering treats each
// anti-aliasing gradation as its own region and emits thousands of stacked
// slivers. Measured on an AI-blackened logo: potrace 1 path / 15.5KB / IoU
// 0.983, VTracer 2014 paths / 196KB.
function isEffectivelyMonochrome(image) {
    const { width: w, height: h, data } = image.bitmap;
    const total = w * h;
    const step = Math.max(1, Math.floor(total / 40000));
    let n = 0, sr = 0, sg = 0, sb = 0;
    for (let p = 0; p < total; p += step) {
        const i = p * 4;
        if (data[i + 3] < 128) continue;
        sr += data[i]; sg += data[i + 1]; sb += data[i + 2]; n++;
    }
    if (n < 16) return false;
    const mr = sr / n, mg = sg / n, mb = sb / n;
    let spread = 0, c = 0;
    for (let p = 0; p < total; p += step) {
        const i = p * 4;
        if (data[i + 3] < 128) continue;
        const dr = data[i] - mr, dg = data[i + 1] - mg, db = data[i + 2] - mb;
        spread += Math.sqrt(dr * dr + dg * dg + db * db);
        c++;
    }
    return (spread / Math.max(1, c)) < 40;
}

// Flattens transparency onto white so potrace sees plain black-on-white with its
// anti-aliasing intact as grey. This also removes the background implicitly —
// transparent becomes white, and white is not traced.
async function flattenOntoWhite(image) {
    const flat = new Jimp(image.bitmap.width, image.bitmap.height, 0xffffffff);
    flat.composite(image, 0, 0);
    return flat.getBufferAsync(Jimp.MIME_PNG);
}

// One background-removal path shared by the mockup tab and the converter, so
// both tabs always agree on what counts as background.
async function cutoutToPng(buffer, maxEdge = CUTOUT_MAX_LONG_EDGE) {
    const image = await Jimp.read(buffer);
    const longEdge = Math.max(image.bitmap.width, image.bitmap.height);
    if (longEdge > maxEdge) {
        image.scale(maxEdge / longEdge, Jimp.RESIZE_BICUBIC);
    }

    const masked = buildTraceMask(image);
    if (masked.stats.usable && masked.mask) applyMaskAsAlpha(image, masked.mask);
    else floodFillBackgroundAlpha(image);

    return image.getBufferAsync(Jimp.MIME_PNG);
}

async function prepareForTrace(buffer) {
    const image = await Jimp.read(buffer);
    const w = image.bitmap.width;
    const h = image.bitmap.height;

    // The border of a logo image is background, effectively without exception,
    // so its mean luminance tells us which way round the artwork is. Transparent
    // counts as light because potrace composites non-opaque pixels over white.
    const step = Math.max(1, Math.floor(Math.min(w, h) / 120));
    let sum = 0;
    let count = 0;
    const sample = (x, y) => {
        const { r, g, b, a } = Jimp.intToRGBA(image.getPixelColor(x, y));
        sum += a < 128 ? 255 : (0.299 * r + 0.587 * g + 0.114 * b);
        count++;
    };
    for (let x = 0; x < w; x += step) { sample(x, 0); sample(x, h - 1); }
    for (let y = 0; y < h; y += step) { sample(0, y); sample(w - 1, y); }
    const lightOnDark = (sum / count) < 128;

    // Detect at the image's OWN resolution — never upscale before masking.
    // Interpolating first turns a crisp margin/panel boundary into a colour
    // ramp, and the panel test measures colour spread along exactly that
    // boundary: the ramp inflates the spread past its limit, the coloured panel
    // stops being recognised as background, and the trace comes out as the
    // filled panel instead of the lettering. Any upscaling for potrace's benefit
    // happens after masking, on the finished black-and-white mask.
    const longEdge = Math.max(w, h);
    if (longEdge > TRACE_MAX_LONG_EDGE) {
        // Keeps tracing time bounded; still far more detail than any logo needs.
        image.scale(TRACE_MAX_LONG_EDGE / longEdge, Jimp.RESIZE_BICUBIC);
    }

    return { image, lightOnDark };
}

app.post('/convert-logo', requireAdmin, upload.single('logo'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded. Send it as multipart/form-data field "logo".' });
    }
    if (!ACCEPTED_IMAGE_TYPES.has(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only PNG, JPG or WEBP files are accepted.' });
    }

    // Single, default option: black, maximum-detail trace — no colour/detail
    // pickers, so the tab stays one upload plus one button. Background detection
    // is entirely local, from the image's own border colour, and runs against the
    // full-resolution original so hairlines keep their true weight.
    let prepared;
    try {
        prepared = await prepareForTrace(req.file.buffer);
    } catch (prepErr) {
        console.error('Could not read image for tracing:', prepErr);
        return res.status(400).json({ error: 'Could not read that image file.', detail: prepErr.message });
    }

    const masked = buildTraceMask(prepared.image);

    // Now that detection is done, give potrace more pixels to fit curves to if
    // the source was small. Scaling the binary mask can only smooth its outline;
    // it cannot change which pixels were judged to be artwork.
    if (masked.image) {
        const maskEdge = Math.max(masked.image.bitmap.width, masked.image.bitmap.height);
        if (maskEdge < TRACE_MIN_LONG_EDGE) {
            masked.image.scale(TRACE_MIN_LONG_EDGE / maskEdge, Jimp.RESIZE_BICUBIC);
        }
    }

    try {
        let svg;
        if (masked.stats.usable) {
            // Solid black artwork on a cleared background. The mask already has
            // the background (and any coloured panel behind the logo) removed,
            // so every artwork pixel — bright highlight and dark bevel alike —
            // is filled the same solid black rather than being split by tone.
            svg = await new Promise((resolve, reject) => {
                potrace.trace(masked.image, {
                    ...MAX_DETAIL_TRACE_OPTIONS,
                    color: '#000000',
                    threshold: 128,
                    blackOnWhite: true,
                }, (err, out) => (err ? reject(err) : resolve(out)));
            });
        } else {
            // The border-is-background assumption failed (artwork bleeds to the
            // edge), so fall back to potrace's own thresholding with the
            // detected polarity.
            svg = await new Promise((resolve, reject) => {
                potrace.trace(prepared.image, {
                    ...MAX_DETAIL_TRACE_OPTIONS,
                    color: '#000000',
                    blackOnWhite: !prepared.lightOnDark,
                }, (err, out) => (err ? reject(err) : resolve(out)));
            });
        }
        const eps = potraceSvgToEps(svg);
        res.json({ svg, eps });
    } catch (traceErr) {
        console.error('Vector trace failed:', traceErr);
        res.status(500).json({ error: 'Vector trace failed.', detail: traceErr.message });
    }
});

// ── Full-colour vectorisation (VTracer) ──────────────────────────────────────
// Sits alongside /convert-logo rather than replacing it: this route produces
// full-colour SVG suitable for general artwork, while /convert-logo stays the
// black-silhouette path used for box printing. VTracer's own binary mode is not
// a substitute — it ignores the alpha channel and turns a cut-out logo into
// white-on-black.

// Deploy debugging: confirms the prebuilt native binary for this container's
// platform actually loaded, which is the failure mode worth catching early.
app.get('/api/convert/health', async (req, res) => {
    try {
        const health = await vectorizeHealth();
        res.json({
            status: 'ok',
            ...health,
            limits: {
                maxUploadMb: MAX_UPLOAD_MB,
                timeoutMs: VTRACER_TIMEOUT_MS,
                maxTraceEdge: VTRACER_MAX_EDGE,
            },
            defaults: VECTORIZE_DEFAULTS,
            aiEnhance: {
                available: aiEnhance.isConfigured(),
                model: process.env.OPENAI_IMAGE_MODEL || aiEnhance.DEFAULT_MODEL,
                quality: process.env.OPENAI_IMAGE_QUALITY || aiEnhance.DEFAULT_QUALITY,
            },
        });
    } catch (err) {
        console.error('VTracer health check failed:', err);
        res.status(500).json({ status: 'error', engine: 'vtracer', detail: err.message });
    }
});

app.post('/api/convert/svg', requireAdmin, upload.single('image'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded. Send it as multipart/form-data field "image".' });
    }
    if (!ACCEPTED_IMAGE_TYPES.has(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only PNG, JPG or WEBP files are accepted.' });
    }

    const opts = parseVectorizeOptions({ ...req.query, ...req.body });
    // On by default: this is a logo tool, and VTracer traces a background panel
    // as a filled rectangle if you leave one there. Turn it off for photographs,
    // where the "background" is part of the subject.
    const wantsCutout = parseBool(req.body.removeBackground ?? req.query.removeBackground, true);
    // Off unless asked for: it costs money per call, and the model redraws rather
    // than upscales, so it must never run silently over a client's brand mark.
    const wantsEnhance = parseBool(req.body.enhance ?? req.query.enhance, false);

    // Decode up front so a corrupt or mislabelled file fails as a 400 here rather
    // than as an opaque engine error later — and so the AI step, if it runs, is
    // never billed for a file that was never going to trace.
    let sourceBuffer = req.file.buffer;
    let sourceMime = req.file.mimetype;
    let enhanceMeta = null;
    let enhanceError = null;
    let enhancedDataUrl = null;
    // Every redraw attempt is billed, accepted or not, so the report adds them all.
    let aiCostUsd = 0;
    const usageSource = req.body.source === 'mockup' ? 'mockup' : 'convert';

    // Decode first: a file that was never going to trace must not be billed for.
    let probe;
    try {
        probe = await Jimp.read(sourceBuffer);
    } catch (readErr) {
        console.warn('Rejected unreadable upload:', readErr.message);
        return res.status(400).json({ error: 'Could not read that image file.', detail: readErr.message });
    }

    if (wantsEnhance) {
        // The AI step is the default path, so a failure here must not take the
        // whole conversion down with it. Out of credit, a revoked key, a slow day
        // at OpenAI — the user still gets a vector traced from their original,
        // and the response says why it is not the enhanced one.
        const originalBuffer = req.file.buffer;
        const originalMime = req.file.mimetype;
        try {
            // Read the wording first so it can be pinned into the prompt. A model
            // told the exact string to reproduce drops letters far less often than
            // one asked to copy what it sees.
            //
            // Read by two different models, and pinned only when they agree. One
            // reader once saw VANILLA in VASTUKOSH; pinned, that became the word
            // the redraw was told to draw, and the same reader then passed it at
            // verification. A string only one eye has seen is not safe to pin.
            let exactText = '';
            let reading = { text: '', agree: false, near: false, distance: 1, reads: [null, null], secondModel: null };
            try {
                reading = await aiEnhance.readLogoTextTwice(originalBuffer, originalMime, OPENAI_TIMEOUT_MS);
                exactText = reading.text;
                if (!reading.agree) {
                    console.warn('Wording readers disagree, not pinning:', JSON.stringify(reading.reads));
                }
            } catch (textErr) {
                console.warn('Could not pre-read logo text:', textErr.message);
            }
            // When the two readers disagreed outright, the cheap one has shown it
            // cannot be trusted on this logo — so the stronger one does the
            // verifying. A near-miss is different: both saw the same word, the
            // wording is essentially known, and the everyday verifier is the one
            // with the track record. The strong model returned an empty reading
            // of a correct redraw on a near-miss, three times running.
            const verifyModel = (reading.agree || reading.near) ? undefined : reading.secondModel;

            // Non-Latin scripts used to skip the redraw entirely, because
            // gpt-image-1 corrupted them and the verifier could not read them well
            // enough to notice. Every model since reproduces them correctly —
            // verified across three runs on a Gujarati logo, every glyph right —
            // so the redraw now runs for every script. The verifier still cannot read
            // them, so what changed is the claim made afterwards, not whether we
            // attempt it.
            const scriptIsVerifiable = !aiEnhance.hasNonLatinScript(exactText || (reading.reads || []).find(Boolean) || '');

            // Then check the wording actually survived. A redraw that silently
            // drops a letter is worse than no redraw at all — it is a corrupted
            // brand mark that still looks plausible. So try twice, and if the
            // wording still does not match, throw the redraw away and trace the
            // original, which cannot lose a character because nothing
            // reinterprets it.
            const attempts = [];
            let accepted = null;
            let lastError = null;
            // Three, not two, and a failed generation now costs an attempt rather
            // than the whole conversion. OpenAI's safety filter rejects perfectly
            // ordinary logos intermittently — one in three on a jewellery mark in
            // testing — and previously that exception escaped the loop, so a
            // transient refusal silently downgraded the result to a plain trace
            // and looked like the redraw had stopped working.
            for (let attempt = 1; attempt <= 3 && !accepted; attempt++) {
                let enhanced;
                try {
                    enhanced = await aiEnhance.enhanceImage(
                        originalBuffer,
                        originalMime,
                        { width: probe.bitmap.width, height: probe.bitmap.height },
                        OPENAI_TIMEOUT_MS,
                        exactText,
                    );
                } catch (genErr) {
                    // A missing or rejected key will fail identically every time,
                    // so give up immediately rather than burning three calls.
                    if (genErr.code === 'ENOKEY' || genErr.code === 'EBADKEY') throw genErr;
                    lastError = genErr;
                    console.warn(`Redraw attempt ${attempt} failed:`, genErr.message);
                    continue;
                }
                aiCostUsd += Number(enhanced.meta && enhanced.meta.estimatedCostUsd) || 0;
                const black = await forceBlack(enhanced.buffer);
                // What the verifier is shown is not what gets traced. The redraw
                // is black artwork on a transparent sheet, and a vision model that
                // composites transparency onto black is looking at black on black
                // — it read one such redraw as empty and rejected it. On white,
                // there is something to read.
                const blackOnWhite = await flattenOntoWhite(await Jimp.read(black));

                let check = null;
                try {
                    check = await aiEnhance.verifyRedraw(originalBuffer, originalMime, blackOnWhite, OPENAI_TIMEOUT_MS, verifyModel);
                } catch (verifyErr) {
                    console.warn('Redraw verification unavailable:', verifyErr.message);
                }

                // On a script the verifier cannot read, an unsure answer is not
                // evidence of a problem — it is the absence of evidence either
                // way. Rejecting on it would mean never redrawing a Gujarati logo
                // no matter how well the model did. So accept, and say plainly
                // afterwards that the wording was not machine-checked.
                // Not conditional on the verifier's own confidence. On a script
                // it cannot read it once reported a confident match on text that
                // was already wrong in its own transcription, so its confidence
                // there carries no information. Trust the redraw, not the check.
                const unverifiable = !scriptIsVerifiable;
                attempts.push({ buffer: black, meta: enhanced.meta, check, unverifiable });

                // Unverifiable is not the same as wrong: keep the redraw but flag
                // that it could not be checked, rather than disabling the feature
                // every time the verifier has a bad minute.
                //
                // With one exception. When the wording could not be confirmed
                // AND the mark has changed, both signals say the same thing: this
                // is a different logo. A mark mismatch alone stays advisory — the
                // verifier has called a correct redraw's mark different before —
                // but it is not alone here, and a plausible-looking wrong logo is
                // the worst thing this tab can hand out.
                // A near-miss between the readers — one letter apart — is not that
                // evidence: both saw the same word. Only a far disagreement, where
                // one reader plainly saw a different word, arms the strict gate.
                const differentLogo = !reading.agree && !reading.near && check && check.shapesMatch === false;
                attempts[attempts.length - 1].differentLogo = differentLogo;
                if (!differentLogo && (!check || check.textMatches || unverifiable)) accepted = attempts[attempts.length - 1];
            }

            if (accepted) {
                sourceBuffer = accepted.buffer;
                sourceMime = 'image/png';
                enhanceMeta = {
                    ...accepted.meta,
                    attempts: attempts.length,
                    expectedText: exactText || (accepted.check && accepted.check.text1) || null,
                    readsAgree: reading.agree,
                    readsNear: reading.near,
                    readsDistance: Math.round(reading.distance * 1000) / 1000,
                    reads: reading.reads,
                    verifyModel: verifyModel || null,
                    verified: accepted.unverifiable ? null : (accepted.check ? accepted.check.textMatches : null),
                    confident: accepted.check ? accepted.check.confident : null,
                    unverifiable: Boolean(accepted.unverifiable),
                    shapesMatch: accepted.check ? accepted.check.shapesMatch : null,
                };
                // Preview the blackened version, so what is shown is what gets traced.
                enhancedDataUrl = 'data:image/png;base64,' + sourceBuffer.toString('base64');
            } else if (attempts.some((a) => a.check && a.check.differsOnlyByDiacritics)) {
                // Last resort before giving up on the redraw: the word is right and
                // only an accent is missing. Losing the whole redraw over one
                // macron is a worse outcome than keeping it and saying so, since
                // the user is looking at both panes anyway.
                const near = attempts.find((a) => a.check && a.check.differsOnlyByDiacritics);
                sourceBuffer = near.buffer;
                sourceMime = 'image/png';
                enhanceMeta = {
                    ...near.meta,
                    attempts: attempts.length,
                    expectedText: exactText || null,
                    verified: false,
                    diacriticsDropped: true,
                    shapesMatch: near.check ? near.check.shapesMatch : null,
                };
                enhancedDataUrl = 'data:image/png;base64,' + sourceBuffer.toString('base64');
                enhanceError = 'the AI dropped an accent (it wrote "' + near.check.text2
                    + '" for "' + near.check.text1 + '") — everything else matches, so check that word before you download';
                console.warn('AI redraw kept with diacritic loss:', near.check.text1, '->', near.check.text2);
            } else if (attempts.length === 0) {
                // Every generation failed outright, so there is no redraw to
                // report on — only why we never got one.
                const msg = (lastError && lastError.message) || 'unknown error';
                enhanceError = /safety system/i.test(msg)
                    ? 'the AI image service refused this image on every attempt, so your original was traced instead'
                    : 'the AI clean-up failed (' + msg.slice(0, 120) + '), so your original was traced instead';
                console.warn('AI redraw produced nothing after 3 attempts —', msg);
            } else if (attempts.every((a) => a.differentLogo)) {
                const oneLine = (t) => String(t || '?').replace(/\s+/g, ' ').trim();
                enhanceError = 'the AI drew a different logo (the mark changed and the wording could not be '
                    + 'confirmed — one reader saw "' + oneLine(reading.reads[0]) + '", the other "'
                    + oneLine(reading.reads[1]) + '"), so your original was traced instead';
                console.warn('AI redraw rejected as a different logo after', attempts.length, 'attempts');
            } else {
                const last = attempts[attempts.length - 1].check;
                enhanceError = 'the AI changed the wording (it produced "' + last.text2
                    + '" instead of "' + last.text1 + '"), so your original was traced instead to keep the logo exact';
                console.warn('AI redraw rejected after', attempts.length, 'attempts —', enhanceError);
            }
            // Whatever happened, say what the checks saw. A rejection that reports
            // nothing about why cannot be told apart from a misjudgement.
            if (!accepted && attempts.length) {
                const last = attempts[attempts.length - 1];
                enhanceMeta = {
                    ...(enhanceMeta || {}),
                    attempts: attempts.length,
                    rejected: true,
                    readsAgree: reading.agree,
                    readsNear: reading.near,
                    readsDistance: Math.round(reading.distance * 1000) / 1000,
                    reads: reading.reads,
                    verifyModel: verifyModel || null,
                    lastCheck: last.check ? {
                        text1: last.check.text1, text2: last.check.text2,
                        textMatches: last.check.textMatches, shapesMatch: last.check.shapesMatch,
                        confident: last.check.confident,
                    } : null,
                };
            }
        } catch (aiErr) {
            if (aiErr && aiErr.code === 'ESKIP') {
                // Deliberate skip; enhanceError already explains why.
            } else {
                const reasons = {
                    ENOKEY: 'AI clean-up is not configured on the server',
                    EBADKEY: 'the AI service rejected our API key',
                    ETIMEDOUT: 'the AI clean-up timed out',
                };
                enhanceError = reasons[aiErr.code] || ('the AI clean-up failed: ' + aiErr.message);
                console.warn('AI enhancement skipped —', enhanceError);
            }
        }
    }

    let raster;          // PNG with alpha, for VTracer
    let flattened;       // continuous greyscale, for potrace
    let sourceSize;
    let monochrome = false;
    let maskedBackground = false;
    try {
        const image = await Jimp.read(sourceBuffer);
        const longEdge = Math.max(image.bitmap.width, image.bitmap.height);
        if (longEdge > VTRACER_MAX_EDGE) {
            image.scale(VTRACER_MAX_EDGE / longEdge, Jimp.RESIZE_BICUBIC);
        }
        sourceSize = { width: image.bitmap.width, height: image.bitmap.height };

        let gray = null;

        if (hasUsableAlpha(image)) {
            // Already cut out — an AI redraw always is. Alpha is the coverage
            // ramp, so read it directly; inferring a background here could only
            // damage what is already exact.
            const cut = image.clone();
            if (wantsEnhance) blackenVisible(cut);
            raster = await cut.getBufferAsync(Jimp.MIME_PNG);
            monochrome = isEffectivelyMonochrome(cut);
            gray = grayscaleFromAlpha(cut);
        } else if (wantsCutout) {
            const masked = buildTraceMask(image);
            const cut = image.clone();
            if (masked.stats.usable && masked.mask) applyMaskAsAlpha(cut, masked.mask);
            else floodFillBackgroundAlpha(cut);

            // Blacken before testing, not after. Asking for the AI pass means the
            // output will be single-colour whatever happens, so testing the
            // original's colours sent a blackened metallic logo to VTracer — 30
            // stacked paths and 107KB for what potrace fits in one.
            if (wantsEnhance) blackenVisible(cut);
            monochrome = isEffectivelyMonochrome(cut);
            raster = await cut.getBufferAsync(Jimp.MIME_PNG);

            // Trace the raw distance field, not the mask built from it. The mask
            // is binary, and by this point has had small components deleted and
            // enclosed holes filled — on one Gujarati logo, 305 removed and 24
            // filled, which is what notched the monogram circle and doubled a
            // digit. The distance field is untouched by either, and being
            // continuous it lets potrace place each edge between pixels rather
            // than tracing a staircase.
            gray = (masked.distances && masked.stats.threshold)
                ? grayscaleForTrace(image, masked.distances, masked.stats.threshold)
                : grayscaleFromAlpha(cut);
            maskedBackground = true;
        } else {
            const cut = image.clone();
            if (wantsEnhance) blackenVisible(cut);
            raster = await cut.getBufferAsync(Jimp.MIME_PNG);
            monochrome = isEffectivelyMonochrome(cut);
        }

        if (monochrome) {
            flattened = gray
                ? await gray.getBufferAsync(Jimp.MIME_PNG)
                : await flattenOntoWhite(image);
        }
    } catch (readErr) {
        console.warn('Rejected unreadable upload:', readErr.message);
        return res.status(400).json({ error: 'Could not read that image file.', detail: readErr.message });
    }

    try {
        let svg;
        let eps = null;
        let ms;
        let engine;

        if (monochrome) {
            // Single colour: potrace fits one optimised path, and svgToEps can
            // convert that, so an EPS comes back for free.
            engine = 'potrace';
            const started = Date.now();
            svg = await new Promise((resolve, reject) => {
                potrace.trace(flattened, {
                    ...MAX_DETAIL_TRACE_OPTIONS,
                    color: '#000000',
                    threshold: 128,
                    blackOnWhite: true,
                }, (err, out) => (err ? reject(err) : resolve(out)));
            });
            ms = Date.now() - started;
            // EPS first: svgToEps reads potrace's single compound path, so it has
            // to see the SVG before that path is broken up.
            try {
                eps = potraceSvgToEps(svg);
            } catch (epsErr) {
                console.warn('EPS conversion skipped:', epsErr.message);
            }

            // Then split the compound path into one object per shape. potrace
            // packs the whole logo into a single <path>, which CorelDRAW imports
            // as one curve with nothing to ungroup and no way to select a piece of
            // it. Splitting is purely structural — holes stay with their shapes,
            // and the rendered result is identical.
            try {
                svg = splitCompoundPaths(svg);
            } catch (splitErr) {
                console.warn('Path split skipped:', splitErr.message);
            }
        } else {
            engine = 'vtracer';
            const traced = await vectorizeToSvg(raster, opts, VTRACER_TIMEOUT_MS);
            svg = traced.svg;
            ms = traced.ms;
        }

        recordUsage({
            kind: 'convert',
            client: clientIdOf(req),
            costUsd: aiCostUsd,
            detail: {
                source: usageSource,
                ai: wantsEnhance ? (enhancedDataUrl ? 'redrawn' : 'fallback') : 'off',
                engine,
            },
        });

        res.json({
            svg,
            eps,
            enhancedPng: enhancedDataUrl,
            meta: {
                engine,
                ms,
                backgroundRemoved: maskedBackground || wantsCutout,
                monochrome,
                options: monochrome ? null : opts,
                size: sourceSize,
                aiEnhance: enhanceMeta,
                aiEnhanceError: enhanceError,
            },
        });
    } catch (traceErr) {
        recordUsage({
            kind: 'convert', client: clientIdOf(req), costUsd: aiCostUsd, ok: false,
            detail: { source: usageSource, error: traceErr.code === 'ETIMEDOUT' ? 'timeout' : 'trace' },
        });
        if (traceErr.code === 'ETIMEDOUT') {
            console.error('VTracer timed out:', traceErr.message);
            return res.status(504).json({ error: 'Conversion took too long. Try a smaller image or fewer colours.' });
        }
        console.error('VTracer failed:', traceErr);
        res.status(500).json({ error: 'Vector trace failed.' });
    }
});

// Multer rejects an oversized upload by throwing rather than calling the route,
// so without this the client sees an HTML error page instead of a usable message.
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ error: `File is too large. Maximum upload size is ${MAX_UPLOAD_MB} MB.` });
        }
        return res.status(400).json({ error: `Upload rejected: ${err.message}` });
    }
    if (err) {
        console.error('Unhandled error:', err);
        return res.status(500).json({ error: 'Server error.' });
    }
    next();
});

// ── Mockup tab: die-line templates ───────────────────────────────────────────
// A template is plain line art on white, captioned with its own style, box type
// and size. One template serves every box colour: the white is repainted in the
// browser at render time, so there is no combinatorial explosion of stored
// images the way there is for the photographic combos above.

// Die-lines are technical drawings, and a raster one caps everything downstream
// at whatever resolution it was scanned or exported at — one uploaded template
// works out at about 104 DPI across the sheet, against the 300 print wants. A
// vector die-line has no such ceiling, so SVG is accepted alongside the raster
// formats and is strongly the better source.
const TEMPLATE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml']);

// Pulls width/height out of an SVG, preferring the viewBox since width/height
// are often given in physical units (mm, in) rather than pixels.
function svgDimensions(text) {
    const vb = /viewBox\s*=\s*["']\s*[-\d.]+[ ,]+[-\d.]+[ ,]+([\d.]+)[ ,]+([\d.]+)/i.exec(text);
    if (vb) return { width: Math.round(parseFloat(vb[1])), height: Math.round(parseFloat(vb[2])) };
    const w = /\bwidth\s*=\s*["']([\d.]+)/i.exec(text);
    const h = /\bheight\s*=\s*["']([\d.]+)/i.exec(text);
    if (w && h) return { width: Math.round(parseFloat(w[1])), height: Math.round(parseFloat(h[1])) };
    return null;
}

// The caption is real text in a vector die-line, so it can be read exactly
// rather than guessed at by a vision model.
function svgCaption(text) {
    const parts = [];
    const re = /<text\b[^>]*>([\s\S]*?)<\/text>/gi;
    let m;
    while ((m = re.exec(text))) {
        const plain = m[1].replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;/gi, ' ').replace(/\s+/g, ' ').trim();
        if (plain) parts.push(plain);
    }
    return parts.join('\n');
}

// Reads style / type / size straight out of a caption we already have as text.
function parseCaption(caption) {
    const lines = String(caption || '').split(/[\n\r]+/).map((l) => l.trim()).filter(Boolean);
    const out = { style: '', type: '', size: '' };
    for (const line of lines) {
        const size = /BOX\s*SIZE\s*[-:]?\s*([0-9.]+\s*[xX*]\s*[0-9.]+(?:\s*[xX*]\s*[0-9.]+)?)/i.exec(line);
        if (size) { out.size = size[1].replace(/\s+/g, ''); continue; }
        if (/BOX\s*COLOUR|BOX\s*COLOR|PRINTING|^JN\b|^QTY\b/i.test(line)) continue;
        if (!out.style) out.style = line;
        else if (!out.type) out.type = line;
    }
    return out;
}

function templateId(style, type, size) {
    return [slugify(style), slugify(type), slugify(size)].filter(Boolean).join('-') || 'template';
}

app.get('/box-templates', ah(async (req, res) => {
    const catalog = await catalogStore.readCatalog();
    res.json({ templates: catalog.boxTemplates || [] });
}));

// Samples the colour a die-line is actually printed in, so the swatch shown in
// the picker is taken from the artwork rather than from a name someone typed.
// The most common opaque colour is the panel fill; cut lines and the sheet
// around it are a small minority of the pixels.
async function sampleArtworkColour(buffer) {
    const image = await Jimp.read(buffer);
    const { width: w, height: h, data } = image.bitmap;
    const total = w * h;
    const step = Math.max(1, Math.floor(total / 60000));
    const counts = new Map();
    for (let p = 0; p < total; p += step) {
        const i = p * 4;
        if (data[i + 3] < 200) continue;
        // Quantised, so anti-aliasing does not split one colour into hundreds.
        const key = ((data[i] >> 3) << 10) | ((data[i + 1] >> 3) << 5) | (data[i + 2] >> 3);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    let bestKey = null;
    let best = 0;
    counts.forEach((n, key) => { if (n > best) { best = n; bestKey = key; } });
    if (bestKey === null) return null;
    const r = ((bestKey >> 10) & 31) << 3;
    const g = ((bestKey >> 5) & 31) << 3;
    const b = (bestKey & 31) << 3;
    return '#' + [r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('');
}

app.get('/box-template-image/:id', ah(async (req, res) => {
    const catalog = await catalogStore.readCatalog();
    const tpl = (catalog.boxTemplates || []).find((t) => t.id === req.params.id);
    if (!tpl) return res.status(404).json({ error: 'Template not found.' });

    // A colour variant is the whole die-line already printed in that colour.
    const wanted = String(req.query.color || '').trim();
    if (wanted && tpl.colors && tpl.colors[wanted]) {
        const v = tpl.colors[wanted];
        return sendStored(res, catalogStore.templateColorKey(tpl.id, wanted, v.ext), 'That colour is not stored for this template.');
    }

    await sendStored(res, catalogStore.templateKey(tpl.id, tpl.ext), 'Template image not found.');
}));

app.post('/admin/box-template', requireAdmin, upload.single('template'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded. Send it as multipart/form-data field "template".' });
    }
    if (!TEMPLATE_TYPES.has(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only SVG, PNG, JPG or WEBP files are accepted.' });
    }
    const isSvg = req.file.mimetype === 'image/svg+xml';

    let styleLabel = String(req.body.styleLabel || '').trim();
    let typeLabel = String(req.body.typeLabel || '').trim();
    let sizeLabel = String(req.body.sizeLabel || '').trim();

    // Read whatever the form left blank off the caption in the artwork itself.
    // Best-effort: a template with the fields filled in by hand must still save
    // if the AI is unconfigured or unreachable.
    let readError = null;
    if (!styleLabel || !sizeLabel) {
        if (isSvg) {
            // No model needed: the caption is text in the file.
            const info = parseCaption(svgCaption(req.file.buffer.toString('utf8')));
            if (!styleLabel) styleLabel = info.style;
            if (!typeLabel) typeLabel = info.type;
            if (!sizeLabel) sizeLabel = info.size;
            if (!styleLabel && !sizeLabel) readError = 'no caption text found in the SVG';
        } else {
            try {
                const info = await aiEnhance.readBoxTemplateInfo(req.file.buffer, req.file.mimetype, OPENAI_TIMEOUT_MS);
                if (!styleLabel) styleLabel = info.style;
                if (!typeLabel) typeLabel = info.type;
                if (!sizeLabel) sizeLabel = info.size;
            } catch (err) {
                readError = err.message;
                console.warn('Could not read die-line caption:', err.message);
            }
        }
    }

    if (!styleLabel && !typeLabel) {
        return res.status(400).json({
            error: 'Could not work out the box style or type. Fill them in and try again.',
            detail: readError,
        });
    }

    const ext = isSvg ? 'svg'
        : (req.file.mimetype === 'image/jpeg' ? 'jpg' : (req.file.mimetype === 'image/webp' ? 'webp' : 'png'));
    const id = templateId(styleLabel, typeLabel, sizeLabel);
    const dims = aiEnhance.parseBoxSize(sizeLabel);

    try {
        // Record the artwork's own pixel size. Placing a logo at a real-world
        // size later needs pixels-per-inch, which needs both halves of that ratio.
        let pixelWidth = null;
        let pixelHeight = null;
        if (isSvg) {
            const dims = svgDimensions(req.file.buffer.toString('utf8'));
            if (!dims) {
                return res.status(400).json({ error: 'That SVG has no width/height or viewBox to size it by.' });
            }
            pixelWidth = dims.width;
            pixelHeight = dims.height;
        } else {
            try {
                const probe = await Jimp.read(req.file.buffer);
                pixelWidth = probe.bitmap.width;
                pixelHeight = probe.bitmap.height;
            } catch (probeErr) {
                return res.status(400).json({ error: 'Could not read that image file.', detail: probeErr.message });
            }
        }

        // Remove any previous file for this id whose extension differs, or the
        // old one would linger and be served instead.
        for (const old of ['png', 'jpg', 'webp', 'svg']) {
            if (old !== ext) await catalogStore.deleteFile(catalogStore.templateKey(id, old));
        }
        await catalogStore.putFile(catalogStore.templateKey(id, ext), req.file.buffer);

        const catalog = await catalogStore.readCatalog();
        catalog.boxTemplates = catalog.boxTemplates || [];
        const entry = {
            id,
            styleLabel,
            typeLabel,
            sizeLabel,
            length: dims ? dims.length : null,
            width: dims ? dims.width : null,
            height: dims ? dims.height : null,
            pixelWidth,
            pixelHeight,
            ext,
            vector: isSvg,
        };
        const idx = catalog.boxTemplates.findIndex((t) => t.id === id);
        if (idx >= 0) catalog.boxTemplates[idx] = { ...catalog.boxTemplates[idx], ...entry };
        else catalog.boxTemplates.push(entry);
        await catalogStore.writeCatalog(catalog);

        res.json({ template: entry, templates: catalog.boxTemplates, readError });
    } catch (err) {
        console.error('Failed to save box template:', err);
        res.status(500).json({ error: 'Failed to save the template.', detail: err.message });
    }
});

// Adds one colour of a die-line. The supplied artwork is already printed in that
// colour, so nothing is tinted at render time — selecting a colour just picks the
// right drawing.
//
// The template is created on first use, which lets a whole folder of sizes and
// colours be pushed in without setting anything up first.
app.post('/admin/box-template-color', requireAdmin, upload.single('template'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No file uploaded. Send it as multipart/form-data field "template".' });
    }
    if (!TEMPLATE_TYPES.has(req.file.mimetype)) {
        return res.status(400).json({ error: 'Only SVG, PNG, JPG or WEBP files are accepted.' });
    }

    const styleLabel = String(req.body.styleLabel || '').trim();
    const typeLabel = String(req.body.typeLabel || '').trim();
    const sizeLabel = String(req.body.sizeLabel || '').trim();
    const colorLabel = String(req.body.colorLabel || '').trim();

    if (!styleLabel && !typeLabel) {
        return res.status(400).json({ error: 'styleLabel or typeLabel is required.' });
    }
    if (!colorLabel) {
        return res.status(400).json({ error: 'colorLabel is required.' });
    }

    const isSvg = req.file.mimetype === 'image/svg+xml';
    const ext = isSvg ? 'svg'
        : (req.file.mimetype === 'image/jpeg' ? 'jpg' : (req.file.mimetype === 'image/webp' ? 'webp' : 'png'));
    const id = templateId(styleLabel, typeLabel, sizeLabel);
    const colorSlug = slugify(colorLabel);
    if (!colorSlug) return res.status(400).json({ error: 'That colour name has no usable characters.' });

    try {
        let pixelWidth = null;
        let pixelHeight = null;
        let hex = null;
        if (isSvg) {
            const dims = svgDimensions(req.file.buffer.toString('utf8'));
            if (!dims) return res.status(400).json({ error: 'That SVG has no width/height or viewBox to size it by.' });
            pixelWidth = dims.width;
            pixelHeight = dims.height;
        } else {
            try {
                const probe = await Jimp.read(req.file.buffer);
                pixelWidth = probe.bitmap.width;
                pixelHeight = probe.bitmap.height;
                hex = await sampleArtworkColour(req.file.buffer);
            } catch (probeErr) {
                return res.status(400).json({ error: 'Could not read that image file.', detail: probeErr.message });
            }
        }

        for (const old of ['png', 'jpg', 'webp', 'svg']) {
            if (old !== ext) await catalogStore.deleteFile(catalogStore.templateColorKey(id, colorSlug, old));
        }
        await catalogStore.putFile(catalogStore.templateColorKey(id, colorSlug, ext), req.file.buffer);

        const catalog = await catalogStore.readCatalog();
        catalog.boxTemplates = catalog.boxTemplates || [];
        let tpl = catalog.boxTemplates.find((t) => t.id === id);
        const dims = aiEnhance.parseBoxSize(sizeLabel);
        if (!tpl) {
            tpl = {
                id, styleLabel, typeLabel, sizeLabel,
                length: dims ? dims.length : null,
                width: dims ? dims.width : null,
                height: dims ? dims.height : null,
                pixelWidth, pixelHeight,
                ext, vector: isSvg,
                colors: {},
            };
            catalog.boxTemplates.push(tpl);
        }
        tpl.colors = tpl.colors || {};
        tpl.colors[colorSlug] = { label: colorLabel, hex, ext, pixelWidth, pixelHeight };
        // Keep the template's own dimensions in step with the artwork it holds.
        tpl.pixelWidth = tpl.pixelWidth || pixelWidth;
        tpl.pixelHeight = tpl.pixelHeight || pixelHeight;
        await catalogStore.writeCatalog(catalog);

        res.json({ template: tpl, colorSlug });
    } catch (err) {
        console.error('Failed to save colour variant:', err);
        res.status(500).json({ error: 'Failed to save that colour.', detail: err.message });
    }
});

// Renames a template without moving it. The id is derived from the labels when
// a template is first created, but it is also the folder its colour artwork
// lives in — nine of these carry twenty-one printed colours each — so renaming
// by re-uploading would mean re-sending a hundred and eighty-nine files to land
// them under a new id. The id stays as it is and only what the picker shows,
// and the dimensions read off the size, change.
app.post('/admin/box-template-labels', requireAdmin, express.json(), ah(async (req, res) => {
    const body = req.body || {};
    const id = String(body.id || '').trim();
    if (!id) return res.status(400).json({ error: 'id is required.' });

    const catalog = await catalogStore.readCatalog();
    catalog.boxTemplates = catalog.boxTemplates || [];
    const tpl = catalog.boxTemplates.find((t) => t.id === id);
    if (!tpl) return res.status(404).json({ error: 'No template with that id.' });

    ['styleLabel', 'typeLabel', 'sizeLabel'].forEach((field) => {
        if (typeof body[field] === 'string' && body[field].trim()) {
            tpl[field] = body[field].trim();
        }
    });

    const dims = aiEnhance.parseBoxSize(tpl.sizeLabel);
    tpl.length = dims ? dims.length : null;
    tpl.width = dims ? dims.width : null;
    tpl.height = dims ? dims.height : null;

    await catalogStore.writeCatalog(catalog);
    res.json({ template: tpl });
}));

app.delete('/admin/box-template/:id', requireAdmin, ah(async (req, res) => {
    const catalog = await catalogStore.readCatalog();
    catalog.boxTemplates = catalog.boxTemplates || [];
    const tpl = catalog.boxTemplates.find((t) => t.id === req.params.id);
    if (!tpl) return res.status(404).json({ error: 'Template not found.' });
    try {
        await catalogStore.deleteFile(catalogStore.templateKey(tpl.id, tpl.ext));
        await catalogStore.deletePrefix(catalogStore.templateColorPrefix(tpl.id));
        catalog.boxTemplates = catalog.boxTemplates.filter((t) => t.id !== req.params.id);
        await catalogStore.writeCatalog(catalog);
        res.json({ templates: catalog.boxTemplates });
    } catch (err) {
        console.error('Failed to delete box template:', err);
        res.status(500).json({ error: 'Failed to delete the template.', detail: err.message });
    }
}));

// ── Mockup tab: vector export ────────────────────────────────────────────────
// The on-screen mockup is a bitmap: a recoloured die-line with a logo composited
// over it. Exporting that as an SVG wrapping a base64 PNG would be a vector file
// in name only — no detail to zoom into and nothing to ungroup. So each layer is
// traced to real paths instead.
//
// The browser sends the two masks it already computed while rendering rather
// than the backend re-deriving them, which keeps one implementation of "which
// pixels are panel" instead of two that can drift apart.

function svgInner(svg) {
    const open = svg.indexOf('>', svg.indexOf('<svg'));
    const close = svg.lastIndexOf('</svg>');
    return (open === -1 || close === -1) ? '' : svg.slice(open + 1, close).trim();
}

// Traces one black-on-white layer into separate, individually selectable paths.
function traceLayer(buffer, fill) {
    return new Promise((resolve, reject) => {
        potrace.trace(buffer, {
            ...MAX_DETAIL_TRACE_OPTIONS,
            color: fill,
            threshold: 128,
            blackOnWhite: true,
        }, (err, svg) => {
            if (err) return reject(err);
            try {
                resolve(svgInner(splitCompoundPaths(svg)));
            } catch (splitErr) {
                console.warn('Layer split skipped:', splitErr.message);
                resolve(svgInner(svg));
            }
        });
    });
}

function escapeXml(text) {
    return String(text)
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// The caption band printed under the die-line. Left as real <text>, not traced
// into curves, for the same reason the supplied die-lines carry theirs that way:
// it is a note to whoever is printing the job, and they need to be able to read
// and edit it. Sized against the drawing's width so it reads the same on a small
// ring box and a large haram box.
function captionBand(lines, width) {
    const size = Math.max(11, Math.round(width * 0.022));
    const lead = Math.round(size * 1.38);
    const pad = Math.round(size * 0.9);
    return { size, lead, pad, band: pad * 2 + lead * lines.length };
}

// Repaints a traced monochrome logo in the printing ink. The Convert pipeline
// traces in black because that is what it redraws in; the die it is going onto
// may be printed in anything.
function recolourTrace(inner, fill) {
    return inner
        .replace(/fill="(?!none")[^"]*"/gi, `fill="${fill}"`)
        .replace(/fill:\s*(?!none)[^;"']+/gi, `fill:${fill}`);
}

app.post('/api/mockup/svg', requireAdmin, upload.fields([
    { name: 'panelMask', maxCount: 1 },
    { name: 'inkMask', maxCount: 1 },
    { name: 'logo', maxCount: 1 },
    { name: 'logoSvg', maxCount: 1 },
]), async (req, res) => {
    const files = req.files || {};
    const panelMask = files.panelMask && files.panelMask[0];
    const inkMask = files.inkMask && files.inkMask[0];
    const logo = files.logo && files.logo[0];
    // A trace the Convert pipeline already produced. Sent as a file rather than
    // a form field because a detailed logo runs to hundreds of kilobytes, well
    // past the default field limit.
    const logoSvgFile = files.logoSvg && files.logoSvg[0];

    if (!panelMask || !inkMask) {
        return res.status(400).json({ error: 'panelMask and inkMask are both required.' });
    }

    const width = clampInt(req.body.width, 1, 20000, 1000);
    const height = clampInt(req.body.height, 1, 20000, 1000);
    const boxColor = /^#[0-9a-f]{6}$/i.test(req.body.boxColor || '') ? req.body.boxColor : '#cccccc';
    const inkColor = /^#[0-9a-f]{6}$/i.test(req.body.inkColor || '') ? req.body.inkColor : '#1a1a1a';
    const printColor = /^#[0-9a-f]{6}$/i.test(req.body.printColor || '') ? req.body.printColor : null;

    try {
        const layers = [];

        const panels = await traceLayer(panelMask.buffer, boxColor);
        if (panels) layers.push('<g id="box-panels">\n' + panels + '\n</g>');

        const ink = await traceLayer(inkMask.buffer, inkColor);
        if (ink) layers.push('<g id="cut-lines">\n' + ink + '\n</g>');

        if (logo) {
            const lx = parseFloat(req.body.logoX);
            const ly = parseFloat(req.body.logoY);
            const lw = parseFloat(req.body.logoW);
            const lh = parseFloat(req.body.logoH);

            const logoImage = await Jimp.read(logo.buffer);
            let inner = '';
            let viewW = logoImage.bitmap.width;
            let viewH = logoImage.bitmap.height;

            // Prefer a trace that has already been made properly. The Convert
            // pipeline cleans the artwork, builds a mask from it and only then
            // traces, which is a far better job than re-tracing the placed
            // bitmap here — and it is the same trace the Convert tab hands out,
            // so the logo on the box and the logo on its own are one file.
            const ready = logoSvgFile ? logoSvgFile.buffer.toString('utf8') : '';
            const readyBox = ready && /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(ready);
            if (readyBox) {
                inner = svgInner(ready);
                viewW = parseFloat(readyBox[1]);
                viewH = parseFloat(readyBox[2]);
                if (printColor) inner = recolourTrace(inner, printColor);
            } else {
                // Single ink, always. A logo goes onto a box in one colour, and
                // potrace gives one clean silhouette per shape — which is what
                // ungroups. Colour clustering was the alternative here, and on a
                // gradient-filled logo it returned a hundred and seventy-odd
                // overlapping slivers: a faithful picture, but nothing anyone
                // could take apart in CorelDRAW. Black when no printing colour
                // has been picked, because by this point the artwork has been
                // redrawn flat black anyway.
                const flat = await flattenOntoWhite(logoImage);
                inner = await traceLayer(flat, printColor || '#000000');
            }

            if (inner && Number.isFinite(lx) && Number.isFinite(ly) && lw > 0 && lh > 0) {
                // The trace is in its own pixel space; place it where the user
                // left it on the mockup.
                const sx = lw / viewW;
                const sy = lh / viewH;
                layers.push(
                    `<g id="logo" transform="translate(${lx.toFixed(2)} ${ly.toFixed(2)}) scale(${sx.toFixed(5)} ${sy.toFixed(5)})">\n`
                    + inner + '\n</g>'
                );
            }
        }

        // The caption goes below the drawing, so the sheet grows to make room for
        // it rather than the die-line being pushed up into it.
        const caption = String(req.body.caption || '')
            .split('\n').map((l) => l.trim()).filter(Boolean).slice(0, 8);
        let sheetH = height;
        if (caption.length) {
            const m = captionBand(caption, width);
            sheetH = height + m.band;
            const texts = caption.map((line, i) =>
                `<text x="${(width / 2).toFixed(1)}" `
                + `y="${(height + m.pad + m.lead * (i + 1) - m.lead * 0.28).toFixed(1)}" `
                + `font-family="Helvetica, Arial, sans-serif" font-size="${m.size}" font-weight="600" `
                + `fill="#1a1a1a" text-anchor="middle">${escapeXml(line)}</text>`
            ).join('\n');
            layers.push('<g id="caption">\n' + texts + '\n</g>');
        }

        const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${sheetH}" `
            + `viewBox="0 0 ${width} ${sheetH}" version="1.1">\n${layers.join('\n')}\n</svg>`;
        res.json({ svg });
    } catch (err) {
        console.error('Mockup vector export failed:', err);
        res.status(500).json({ error: 'Could not build the vector file.', detail: err.message });
    }
});

// ── One-time import from another deployment ───────────────────────────────────
//
// Copies the catalog and every stored image from a running deployment of this
// same backend (for instance the Railway one) into this one's storage, through
// that deployment's public read routes. It runs here, on the new host, so the
// database only ever needs to accept connections from its own server.
// Started by POST, followed by GET; the copy runs in the background because a
// couple of hundred images outlast a proxy's request timeout.
let importJob = null;

async function runImport(source) {
    const job = importJob;
    const get = async (pathname) => {
        const r = await fetch(source + pathname);
        if (!r.ok) {
            const err = new Error(`${pathname} returned ${r.status}`);
            err.status = r.status;
            throw err;
        }
        return r;
    };
    const copy = async (pathname, key) => {
        try {
            const buf = Buffer.from(await (await get(pathname)).arrayBuffer());
            await catalogStore.putFile(key, buf);
            job.copied++;
            job.bytes += buf.length;
        } catch (err) {
            // Absent at the source is not a failure: a template built only from
            // printed colour artwork has no base image there either.
            if (err.status === 404) job.absentAtSource.push(key);
            else job.failed.push(`${key}: ${err.message}`);
        }
        job.done++;
    };
    const catalog = await (await get('/catalog')).json();
    const tasks = [];
    for (const tpl of catalog.boxTemplates || []) {
        const id = encodeURIComponent(tpl.id);
        tasks.push(() => copy(`/box-template-image/${id}`, catalogStore.templateKey(tpl.id, tpl.ext)));
        for (const [slug, v] of Object.entries(tpl.colors || {})) {
            tasks.push(() => copy(`/box-template-image/${id}?color=${encodeURIComponent(slug)}`,
                catalogStore.templateColorKey(tpl.id, slug, v.ext)));
        }
    }
    for (const c of catalog.combos || []) {
        for (const kind of ['mockup', 'die']) {
            tasks.push(() => copy(`/images/${c.type}/${c.style}/${c.color}/${kind}`,
                catalogStore.comboKey(c.type, c.style, c.color, kind)));
        }
    }
    job.total = tasks.length;
    // A handful at a time: quick, without hammering the source.
    let next = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
        while (next < tasks.length) await tasks[next++]();
    }));
    // The catalog goes in last, so nothing is listed before its images exist.
    await catalogStore.writeCatalog(catalog);
    job.templates = (catalog.boxTemplates || []).length;
}

app.post('/admin/import-from', requireAdmin, express.json(), (req, res) => {
    const source = String((req.body || {}).source || '').trim().replace(/\/+$/, '');
    if (!/^https?:\/\/[^\s]+$/.test(source)) {
        return res.status(400).json({ error: 'source must be the http(s) address of the deployment to copy from.' });
    }
    if (importJob && importJob.state === 'running') {
        return res.status(409).json({ error: 'An import is already running.', job: importJob });
    }
    importJob = { state: 'running', source, startedAt: new Date().toISOString(), total: null, done: 0, copied: 0, bytes: 0, failed: [], absentAtSource: [] };
    runImport(source)
        .then(() => { importJob.state = importJob.failed.length ? 'finished with failures' : 'finished'; })
        .catch((err) => { importJob.state = 'failed'; importJob.error = err.message; })
        .finally(() => { importJob.finishedAt = new Date().toISOString(); });
    res.status(202).json({ job: importJob });
});

app.get('/admin/import-from', requireAdmin, (req, res) => {
    res.json({ storage: catalogStore.describe(), job: importJob });
});

// Errors from routes registered after the first error handler would otherwise
// fall through to Express's default HTML page.
app.use((err, req, res, next) => {
    if (err instanceof multer.MulterError) {
        return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: `Upload rejected: ${err.message}` });
    }
    console.error('Unhandled error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Server error.' });
});

const PORT = process.env.PORT || 3000;
// Storage first: a database that cannot be reached should stop the service with
// a clear message, not leave it running and failing on every request.
catalogStore.init()
    .then(() => {
        app.listen(PORT, () => {
            console.log(`mockupdibiaa-backend listening on port ${PORT} — storage: ${catalogStore.describe()}`);
        });
    })
    .catch((err) => {
        console.error(`Storage could not be opened (${catalogStore.describe()}): ${err.message}`);
        process.exit(1);
    });
