// ── Mockup tab ───────────────────────────────────────────────────────────────
//
// Die-line templates are stored once as plain line art on white. Selecting a box
// colour repaints that white in the browser rather than fetching a different
// image, so one template covers all 26 colours instead of 26 stored variants.
//
// Loaded after admin.js, so BACKEND_URL, colorMap, adminAuthHeaders and
// showAdminMsg are already defined.

const BOX_COLOURS = [
    ['YELLOW GOLDEN', '#DB9739'],
    ['ROSE PINK', '#D9A2B5'],
    ['BABY PINK', '#F5B5D2'],
    ['MAROON', '#90385B'],
    ['PINK', '#E67F9C'],
    ['DARK GREY', '#727271'],
    ['GREY', '#C3C3C3'],
    ['DARK BROWN', '#634C3F'],
    ['WINE', '#4F2737'],
    ['RUST', '#B7410E'],
    ['Laminated - Mouve', '#857DB8'],
    ['RED', '#E31E24'],
    ['BLACK', '#2B2A29'],
    ['YELLOW', '#FECC00'],
    ['COLOMBO CREAM', '#C9B591'],
    ['CREAM', '#FFF9D7'],
    ['DARK BLUE', '#212163'],
    ['BLUE', '#3E599C'],
    ['GREEN', '#2B6360'],
    ['MINT GREEN', '#95BB96'],
    ['PARROT GREEN', '#78D62B'],
    ['OLIVE GREEN', '#5C6621'],
    ['SKY BLUE', '#0DADDE'],
    ['Laminate - White', '#FEFEFE'],
    ['Laminated - PINK', '#E67F9C'],
    ['Laminated - Green', '#26514E'],
    // Metallic stocks. These are not colours a fill can reproduce — the whole
    // point of them is the sheen, which moves across the sheet — so each one
    // carries the actual card as an image. The hex beside it is that card's
    // average colour, used for the swatch, for the printed vector, and wherever
    // else a single value is the honest answer.
    ['METALLIC GOLD', '#D6BB64', 'metallic/gold.jpg'],
    ['METALLIC MINT', '#CCE6CF', 'metallic/mint.jpg'],
    ['METALLIC ROSE', '#E8BBBE', 'metallic/rose.jpg'],
    ['METALLIC PURPLE', '#533A8D', 'metallic/purple.jpg'],
    ['METALLIC SILVER', '#ACB2B5', 'metallic/silver.jpg'],
    ['METALLIC PEARL', '#DDE2DC', 'metallic/pearl.jpg'],
];

// The metallic card currently selected, as pixels, or null for a flat colour.
// Held here rather than passed through every 3D builder: one box is rendered at
// a time, and the alternative was threading it through six call sites that have
// no other reason to know about it.
let bmBoxTexture = null;

// Fabric writes its own pixel width/height onto the canvas elements inline, so
// a fixed size cannot be reined in by CSS afterwards without breaking the
// pointer maths that makes the logo draggable. Measure the space available and
// build the canvas at that size instead.
const BM_CANVAS_MIN = 260;
const BM_CANVAS_MAX = 1100;

let bmTemplates = [];
let bmLogoFile = null;
let bmLogoUrl = null;            // background-removed logo, as a data URL
let bmLogoNatural = { w: 0, h: 0 };
let bmLogoAspect = 0;            // height over width of the artwork itself
let bmCanvas = null;
let bmLogoObject = null;
let bmExportMultiplier = 1;
// What the vector export needs, captured while rendering: the same masks the
// recolour worked from, so the SVG cannot disagree with the picture on screen.
let bmLastRender = null;
let bmLogoSource = null;      // recoloured logo PNG, reused by the vector export
let bmLogoVector = null;      // the Convert pipeline's own trace of this logo
let bmLogoAiNote = '';        // what the redraw did, for the line under the mockup
let bm3dContext = null;       // geometry the live logo update needs

function bmHex(hex) {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return [0, 0, 0];
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// ── Template selection ──

// Rebuilds the colour list. A template that ships its own colour artwork offers
// exactly those colours — anything else would be a colour you cannot actually
// produce. Templates without artwork fall back to the standard list, which is
// still tinted at render time.
function bmRenderColourOptions(pairs, slugs) {
    const sel = document.getElementById('bmColor');
    const previous = bmSelectedColourName();

    sel.innerHTML = '<option value="">--Select--</option>';
    pairs.forEach(function (pair, idx) {
        const o = document.createElement('option');
        o.value = slugs ? slugs[idx] : pair[1];
        o.textContent = pair[0];
        o.dataset.hex = pair[1];
        if (pair[2]) o.dataset.texture = pair[2];
        sel.appendChild(o);
    });

    // Keep the chosen colour selected across a template change where it exists.
    const match = [...sel.options].find(function (o) { return o.value && o.textContent === previous; });
    sel.value = match ? match.value : '';
    bmSyncColourChip();
}

function bmSelectedColourName() {
    const sel = document.getElementById('bmColor');
    const o = sel.options[sel.selectedIndex];
    return o && o.value ? o.textContent : '';
}

// Name the colour, but show it too: WINE and MAROON are not tellable apart from
// their names alone.
function bmSyncColourChip() {
    const sel = document.getElementById('bmColor');
    const chip = document.getElementById('bmColorChip');
    if (!chip) return;
    const o = sel.options[sel.selectedIndex];
    const hex = o && o.dataset ? o.dataset.hex : '';
    const texture = o && o.dataset ? o.dataset.texture : '';
    chip.style.background = hex || 'transparent';
    // A metallic card shows as the card, not as its average — the swatch is the
    // only place you can tell gold leaf from mustard before generating.
    chip.style.backgroundImage = texture ? 'url("' + texture + '")' : 'none';
    chip.style.backgroundSize = texture ? 'cover' : '';
    chip.style.display = hex ? 'block' : 'none';
}

// What the printing colour is called, as the dropdown puts it. "None (leave it
// black)" is trimmed back to "Black" — the parenthesis is guidance for whoever
// is choosing, not something to print on a die-line.
function bmSelectedPrintingName() {
    const sel = document.getElementById('bmPrintColor');
    const o = sel.options[sel.selectedIndex];
    const text = (o && o.textContent || '').trim();
    if (!text || text.indexOf('--') === 0) return '-';
    if (sel.value === 'None') return 'Black';
    return text;
}

// The chosen card's image path, if it is a metallic one.
function bmSelectedTexture() {
    const sel = document.getElementById('bmColor');
    const o = sel.options[sel.selectedIndex];
    return (o && o.dataset && o.dataset.texture) || '';
}

// The card laid across the whole sheet, as pixels. Scaled to cover rather than
// stretched, so the grain keeps its proportions, and drawn once at the die's own
// resolution so every panel takes its colour from the same continuous sheet —
// which is what a real printed sheet does.
async function bmTexturePixels(url, w, h) {
    const img = await bmLoadImage(url);
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d');
    const scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
    const dw = img.naturalWidth * scale;
    const dh = img.naturalHeight * scale;
    ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
    return ctx.getImageData(0, 0, w, h).data;
}

function bmColoursForTemplate(tpl) {
    const colours = tpl && tpl.colors ? Object.keys(tpl.colors) : [];
    if (!colours.length) return null;
    const sorted = colours.sort(function (a, b) {
        return tpl.colors[a].label.localeCompare(tpl.colors[b].label);
    });
    return {
        pairs: sorted.map(function (k) { return [tpl.colors[k].label, tpl.colors[k].hex || '#cccccc']; }),
        slugs: sorted,
    };
}

function bmPopulateColours() {
    bmRenderColourOptions(BOX_COLOURS, null);
    document.getElementById('bmColor').addEventListener('change', bmSyncColourChip);

    // Printing colours come from the shared palette in boxscript.js.
    const print = document.getElementById('bmPrintColor');
    const none = document.createElement('option');
    none.value = 'None';
    // Not "keep logo colours" any more: the artwork reaching this point has
    // already been redrawn flat black, so there are no original colours left to
    // keep and saying otherwise would be a promise the tab no longer keeps.
    none.textContent = 'None (leave it black)';
    print.appendChild(none);
    Object.keys(colorMap).sort().forEach(function (key) {
        const o = document.createElement('option');
        o.value = key;
        o.textContent = key.charAt(0).toUpperCase() + key.slice(1);
        print.appendChild(o);
    });

    // Show the ink colour rather than only naming it.
    const chip = document.getElementById('bmPrintChip');
    const syncChip = function () {
        const rgb = colorMap[(print.value || '').toLowerCase()];
        chip.style.background = rgb ? 'rgb(' + rgb.join(',') + ')' : 'transparent';
        chip.style.display = rgb ? 'block' : 'none';
    };
    print.addEventListener('change', syncChip);
    syncChip();
}

function bmRefreshStyleOptions() {
    // Lives here rather than in the loader so it also updates straight after an
    // upload or a delete, not just on a fresh fetch.
    const empty = document.getElementById('bmEmptyState');
    if (empty) empty.style.display = bmTemplates.length ? 'none' : 'flex';

    const styleSel = document.getElementById('bmStyle');
    const current = styleSel.value;
    const styles = [...new Set(bmTemplates.map(function (t) { return t.styleLabel; }).filter(Boolean))];
    styleSel.innerHTML = '<option value="">--Select--</option>';
    styles.forEach(function (s) {
        const o = document.createElement('option');
        o.value = s; o.textContent = s;
        styleSel.appendChild(o);
    });
    if (styles.includes(current)) styleSel.value = current;
    bmRefreshTypeOptions();
}

function bmRefreshTypeOptions() {
    const style = document.getElementById('bmStyle').value;
    const typeSel = document.getElementById('bmType');
    const current = typeSel.value;
    const matches = bmTemplates.filter(function (t) { return t.styleLabel === style; });
    typeSel.innerHTML = '<option value="">--Select--</option>';
    matches.forEach(function (t) {
        const o = document.createElement('option');
        o.value = t.id;
        // A style like 100 CUT has no separate type, so fall back to the size.
        o.textContent = (t.typeLabel || t.styleLabel) + (t.sizeLabel ? ' — ' + t.sizeLabel : '');
        typeSel.appendChild(o);
    });
    if ([...typeSel.options].some(function (o) { return o.value === current; })) typeSel.value = current;
}

function bmSelectedTemplate() {
    const id = document.getElementById('bmType').value;
    return bmTemplates.find(function (t) { return t.id === id; }) || null;
}

// What the Report tab records about a mockup: which box, in which colours.
function bmUsageDetail() {
    const tpl = bmSelectedTemplate();
    const optionText = function (id) {
        const sel = document.getElementById(id);
        const opt = sel && sel.options[sel.selectedIndex];
        return opt && opt.value ? opt.textContent.trim() : '';
    };
    return {
        template: tpl ? [tpl.styleLabel, tpl.typeLabel, tpl.sizeLabel].filter(Boolean).join(' · ') : '',
        colour: optionText('bmColor'),
        print: optionText('bmPrintColor'),
    };
}

// Swap the palette whenever the chosen die-line changes.
function bmSyncColoursToTemplate() {
    const tpl = bmSelectedTemplate();
    const own = bmColoursForTemplate(tpl);
    if (own) bmRenderColourOptions(own.pairs, own.slugs);
    else bmRenderColourOptions(BOX_COLOURS, null);
}

async function bmLoadTemplates() {
    try {
        const res = await fetch(BACKEND_URL + '/box-templates');
        const data = await res.json();
        bmTemplates = data.templates || [];
    } catch (err) {
        bmTemplates = [];
    }
    bmRefreshStyleOptions();
    bmRenderTemplateList();
}

// ── Recolouring ──

// Repaints only the box itself, leaving everything around it transparent.
//
// Painting every white pixel floods the whole sheet — the margins and the
// printed caption end up the box colour too, which is not what a mockup shows.
// The die-line encloses the panels, so a flood fill inward from the image border
// separates the two: white reachable from an edge is the sheet around the box,
// white the fill cannot reach is a panel. Cut lines block the fill, which is
// exactly what they represent.
//
// Panels are then painted and the surrounding sheet is dropped to transparent,
// keeping only its ink so the caption stays readable.
const BM_WHITE = 205;        // luminance above which a pixel counts as blank
const BM_EDGE_GROW = 2;      // px of panel edge absorbed into the painted area
// A panel that survives the fill should account for a decent share of the sheet.
// Well under this means the fill escaped through a broken line rather than that
// the die-line genuinely has little area.
const BM_MIN_PAINTED = 0.25;

// Marks the sheet around the box, stopping at cut lines. Lines are thickened by
// `grow` first: a hairline in a scaled or JPEG-compressed die-line breaks into
// gaps a single pixel wide, and one gap anywhere lets the fill flood a panel and
// leave it unpainted.
function bmFloodOutside(lum, w, h, grow) {
    const total = w * h;
    const blocked = new Uint8Array(total);
    for (let p = 0; p < total; p++) if (lum[p] <= BM_WHITE) blocked[p] = 1;

    for (let step = 0; step < grow; step++) {
        const wider = new Uint8Array(blocked);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const p = y * w + x;
                if (blocked[p]) continue;
                if ((x > 0 && blocked[p - 1]) || (x < w - 1 && blocked[p + 1])
                    || (y > 0 && blocked[p - w]) || (y < h - 1 && blocked[p + w])) wider[p] = 1;
            }
        }
        blocked.set(wider);
    }

    const outside = new Uint8Array(total);
    const queue = new Int32Array(total);
    let head = 0, tail = 0;
    const push = (p) => { if (!outside[p] && !blocked[p]) { outside[p] = 1; queue[tail++] = p; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (head < tail) {
        const p = queue[head++];
        const x = p % w, y = (p / w) | 0;
        if (x > 0) push(p - 1);
        if (x < w - 1) push(p + 1);
        if (y > 0) push(p - w);
        if (y < h - 1) push(p + w);
    }
    return { outside, blocked };
}

// Repaints only the box itself, leaving everything around it transparent.
//
// Painting every white pixel floods the whole sheet — the margins and the
// printed caption end up the box colour too, which is not what a mockup shows.
// The die-line encloses the panels, so a flood fill inward from the image border
// separates the two: white reachable from an edge is the sheet around the box,
// white the fill cannot reach is a panel.
//
// Panels are then painted and the surrounding sheet is dropped to transparent,
// keeping only its ink so the caption stays readable.
function bmRecolour(sourceCanvas, hex, region, texture) {
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const total = w * h;
    const [br, bg, bb] = bmHex(hex);
    // A metallic card decides the ink by its average brightness, not by any one
    // pixel: a gold sheet runs from near-white to bronze, and reading the colour
    // under the logo would flip the ink from light to dark as it was dragged.
    let boxLum = 0.299 * br + 0.587 * bg + 0.114 * bb;
    if (texture) {
        let sum = 0, n = 0;
        for (let p = 0; p < total; p += 97) {
            const i = p * 4;
            sum += 0.299 * texture[i] + 0.587 * texture[i + 1] + 0.114 * texture[i + 2];
            n++;
        }
        if (n) boxLum = sum / n;
    }
    // On a dark box, black ink on near-black card is invisible.
    const ink = boxLum < 110 ? [245, 245, 245] : [26, 26, 26];

    const ctx = sourceCanvas.getContext('2d');
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;

    const lum = new Uint8Array(total);
    for (let p = 0; p < total; p++) {
        const i = p * 4;
        lum[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }

    // How much of the drawing we would expect a healthy fill to cover.
    const artArea = region
        ? Math.max(1, (region.right - region.left) * (region.bottom - region.top))
        : total;

    // Try progressively thicker lines until the panels stop leaking. A clean
    // die-line succeeds on the first pass and never pays for the rest.
    let best = null;
    for (const grow of [1, 2, 3, 5]) {
        const { outside } = bmFloodOutside(lum, w, h, grow);
        let painted = 0;
        const mask = new Uint8Array(total);
        for (let p = 0; p < total; p++) {
            if (!outside[p] && lum[p] > BM_WHITE) { mask[p] = 1; painted++; }
        }
        if (!best || painted > best.painted) best = { mask, painted };
        if (painted / artArea >= BM_MIN_PAINTED) break;
    }

    // Enclosed does not always mean panel: the counters inside caption letters —
    // the hole in an O or a Q — are enclosed too, and painting them speckles the
    // text. Panels and counters are far apart in size (measured: 5,000-44,000 px
    // against 13-16), so discarding small components is safe.
    const enclosed = best.mask;
    const label = new Int32Array(total);
    const queue = new Int32Array(total);
    const sizes = [0];
    let next = 1;
    for (let start = 0; start < total; start++) {
        if (!enclosed[start] || label[start]) continue;
        let count = 0, head = 0, tail = 0;
        queue[tail++] = start;
        label[start] = next;
        while (head < tail) {
            const p = queue[head++];
            count++;
            const x = p % w, y = (p / w) | 0;
            const step = (q) => { if (enclosed[q] && !label[q]) { label[q] = next; queue[tail++] = q; } };
            if (x > 0) step(p - 1);
            if (x < w - 1) step(p + 1);
            if (y > 0) step(p - w);
            if (y < h - 1) step(p + w);
        }
        sizes.push(count);
        next++;
    }
    let largest = 0;
    for (let i = 1; i < sizes.length; i++) if (sizes[i] > largest) largest = sizes[i];
    const minArea = Math.max(total * 0.0006, largest * 0.02);

    let panel = new Uint8Array(total);
    for (let p = 0; p < total; p++) if (label[p] && sizes[label[p]] >= minArea) panel[p] = 1;

    // Measure each panel that survived. Which one the logo is sitting on decides
    // which face of the folded box it belongs to, so the die-line's own layout
    // has to be readable, not just its total ink.
    const boxes = new Map();
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const id = label[p];
            if (!id || sizes[id] < minArea) continue;
            let b = boxes.get(id);
            if (!b) { b = { id, minX: x, maxX: x, minY: y, maxY: y, area: sizes[id] }; boxes.set(id, b); }
            if (x < b.minX) b.minX = x;
            if (x > b.maxX) b.maxX = x;
            if (y < b.minY) b.minY = y;
            if (y > b.maxY) b.maxY = y;
        }
    }
    const panelBoxes = [...boxes.values()].map(function (b) {
        return { ...b, cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2,
                 width: b.maxX - b.minX + 1, height: b.maxY - b.minY + 1 };
    });

    // Grow over the cut lines so a panel edge is drawn on the box colour rather
    // than left stranded on the transparent sheet.
    for (let step = 0; step < BM_EDGE_GROW; step++) {
        const grown = new Uint8Array(panel);
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) {
                const p = y * w + x;
                if (panel[p]) continue;
                if ((x > 0 && panel[p - 1]) || (x < w - 1 && panel[p + 1])
                    || (y > 0 && panel[p - w]) || (y < h - 1 && panel[p + w])) grown[p] = 1;
            }
        }
        panel = grown;
    }

    for (let p = 0; p < total; p++) {
        const i = p * 4;
        const t = lum[p] / 255;
        if (panel[p]) {
            // Flat card: one colour. Metallic: this pixel's own colour off the
            // sheet, so the sheen runs across the panels the way it runs across
            // the card.
            const cr = texture ? texture[i] : br;
            const cg = texture ? texture[i + 1] : bg;
            const cb = texture ? texture[i + 2] : bb;
            d[i] = ink[0] + (cr - ink[0]) * t;
            d[i + 1] = ink[1] + (cg - ink[1]) * t;
            d[i + 2] = ink[2] + (cb - ink[2]) * t;
            d[i + 3] = 255;
        } else {
            // Off the box: keep the ink, drop the paper.
            d[i] = 26; d[i + 1] = 26; d[i + 2] = 26;
            d[i + 3] = Math.round((1 - t) * 255);
        }
    }
    ctx.putImageData(img, 0, 0);

    // Black-on-white copies of the two layers, for potrace to trace later. Built
    // here because this is where the panel/ink split is actually decided.
    const layerCanvas = (test) => {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const cctx = c.getContext('2d');
        const li = cctx.createImageData(w, h);
        const ld = li.data;
        for (let p = 0; p < total; p++) {
            const v = test(p) ? 0 : 255;
            const i = p * 4;
            ld[i] = v; ld[i + 1] = v; ld[i + 2] = v; ld[i + 3] = 255;
        }
        cctx.putImageData(li, 0, 0);
        return c;
    };

    return {
        canvas: sourceCanvas,
        panelBoxes,
        panelMask: layerCanvas((p) => panel[p]),
        inkMask: layerCanvas((p) => lum[p] <= BM_WHITE),
        ink: '#' + ink.map((n) => n.toString(16).padStart(2, '0')).join(''),
        // The template's own grey levels, kept for the print-resolution PNG. The
        // masks above are binary, and enlarging a binary edge gives a wobble; the
        // grey levels carry where the edge really was, to a fraction of a pixel.
        lum,
    };
}

// Reads the layers out of a die-line that is ALREADY printed in its colour.
//
// Nothing is tinted here: the supplied artwork is the finished thing, so the job
// is only to work out which pixels are panel and which are cut line, for logo
// placement, the 3D faces and the vector export. That is the reverse of the
// white-template path, where panels were the gaps the flood fill could not
// reach — here the panels are the ink and the sheet around them is transparent.
const BM_COLOUR_TOLERANCE = 46;   // distance from the panel colour that still counts as panel

function bmLayersFromArtwork(sourceCanvas) {
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const total = w * h;
    const ctx = sourceCanvas.getContext('2d');
    const img = ctx.getImageData(0, 0, w, h);
    const d = img.data;

    // The panel colour is simply the commonest opaque one: cut lines and any
    // caption are a small minority of a printed area.
    const counts = new Map();
    const step = Math.max(1, Math.floor(total / 60000));
    for (let p = 0; p < total; p += step) {
        const i = p * 4;
        if (d[i + 3] < 200) continue;
        const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
        counts.set(key, (counts.get(key) || 0) + 1);
    }
    let bestKey = null, best = 0;
    counts.forEach(function (n, key) { if (n > best) { best = n; bestKey = key; } });
    if (bestKey === null) return null;
    const pr = ((bestKey >> 10) & 31) << 3;
    const pg = ((bestKey >> 5) & 31) << 3;
    const pb = (bestKey & 31) << 3;

    const panel = new Uint8Array(total);
    const ink = new Uint8Array(total);
    const tol2 = BM_COLOUR_TOLERANCE * BM_COLOUR_TOLERANCE;
    for (let p = 0; p < total; p++) {
        const i = p * 4;
        if (d[i + 3] < 128) continue;                 // the sheet around the die-line
        const dr = d[i] - pr, dg = d[i + 1] - pg, db = d[i + 2] - pb;
        if (dr * dr + dg * dg + db * db <= tol2) panel[p] = 1;
        else ink[p] = 1;                              // creases, cuts, any printed rule
    }

    // Label the panels so each one can be matched to a face of the folded box.
    const label = new Int32Array(total);
    const queue = new Int32Array(total);
    const sizes = [0];
    let next = 1;
    for (let start = 0; start < total; start++) {
        if (!panel[start] || label[start]) continue;
        let count = 0, head = 0, tail = 0;
        queue[tail++] = start;
        label[start] = next;
        while (head < tail) {
            const q = queue[head++];
            count++;
            const x = q % w, y = (q / w) | 0;
            const push = (n) => { if (panel[n] && !label[n]) { label[n] = next; queue[tail++] = n; } };
            if (x > 0) push(q - 1);
            if (x < w - 1) push(q + 1);
            if (y > 0) push(q - w);
            if (y < h - 1) push(q + w);
        }
        sizes.push(count);
        next++;
    }
    let largest = 0;
    for (let i = 1; i < sizes.length; i++) if (sizes[i] > largest) largest = sizes[i];
    const minArea = Math.max(total * 0.0006, largest * 0.02);

    const boxes = new Map();
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = y * w + x;
            const id = label[p];
            if (!id || sizes[id] < minArea) continue;
            let b = boxes.get(id);
            if (!b) { b = { id, minX: x, maxX: x, minY: y, maxY: y, area: sizes[id] }; boxes.set(id, b); }
            if (x < b.minX) b.minX = x;
            if (x > b.maxX) b.maxX = x;
            if (y < b.minY) b.minY = y;
            if (y > b.maxY) b.maxY = y;
        }
    }
    const panelBoxes = [...boxes.values()].map(function (b) {
        return { ...b, cx: (b.minX + b.maxX) / 2, cy: (b.minY + b.maxY) / 2,
                 width: b.maxX - b.minX + 1, height: b.maxY - b.minY + 1 };
    });

    const layerCanvas = (test) => {
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        const cctx = c.getContext('2d');
        const li = cctx.createImageData(w, h);
        const ld = li.data;
        for (let p = 0; p < total; p++) {
            const v = test(p) ? 0 : 255;
            const i = p * 4;
            ld[i] = v; ld[i + 1] = v; ld[i + 2] = v; ld[i + 3] = 255;
        }
        cctx.putImageData(li, 0, 0);
        return c;
    };

    const panelLum = 0.299 * pr + 0.587 * pg + 0.114 * pb;
    return {
        canvas: sourceCanvas,
        panelBoxes,
        panelMask: layerCanvas((p) => panel[p]),
        inkMask: layerCanvas((p) => ink[p]),
        boxColour: '#' + [pr, pg, pb].map((n) => n.toString(16).padStart(2, '0')).join(''),
        ink: panelLum < 110 ? '#f5f5f5' : '#1a1a1a',
    };
}

// Finds where the die-line drawing ends and its printed caption begins.
//
// Every template has a block of text under the artwork, and a logo centred on
// the whole image would land in that text. Gap width is not a reliable way to
// split them — the blank band between drawing and caption can be as narrow as
// the leading between two caption lines.
//
// What does separate them cleanly is run length. A die-line is made of long
// continuous edges: a panel edge is a run of hundreds of dark pixels across a
// single row. Text is made of short strokes, a few pixels each, however bold it
// is. So the last row containing a long unbroken run marks the bottom of the
// drawing, and everything below it is caption. Measured on a template whose
// drawing rows carry runs of 200+ px against caption strokes under 15 px, the
// two populations do not overlap anywhere near the threshold.
const BM_STRUCTURAL_RUN = 0.15;   // fraction of image width

function bmArtworkRegion(sourceCanvas) {
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const ctx = sourceCanvas.getContext('2d');
    const d = ctx.getImageData(0, 0, w, h).data;
    const minRun = Math.max(8, Math.round(w * BM_STRUCTURAL_RUN));

    const dark = (x, y) => {
        const i = (y * w + x) * 4;
        return (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]) < 160;
    };

    let firstStructural = -1;
    let lastStructural = -1;
    for (let y = 0; y < h; y++) {
        let run = 0;
        let structural = false;
        for (let x = 0; x < w; x++) {
            if (dark(x, y)) {
                run++;
                if (run >= minRun) { structural = true; break; }
            } else {
                run = 0;
            }
        }
        if (structural) {
            if (firstStructural === -1) firstStructural = y;
            lastStructural = y;
        }
    }

    // A template with no long edges at all (an unusual die-line, or a photo)
    // falls back to the full frame rather than placing the logo somewhere
    // arbitrary.
    if (firstStructural === -1) return { top: 0, bottom: h, left: 0, right: w };

    // Vertical panel edges sit between the horizontal ones and carry no long
    // horizontal run, so widen the band to whatever ink lies within it.
    let top = firstStructural, bottom = lastStructural + 1;
    let left = w, right = 0;
    for (let y = top; y < bottom; y++) {
        for (let x = 0; x < w; x++) {
            if (dark(x, y)) {
                if (x < left) left = x;
                if (x > right) right = x;
            }
        }
    }
    if (left > right) { left = 0; right = w; }
    return { top, bottom, left, right };
}

// Pixels per inch for the template. The flat die-line spans the box's length
// plus a wall on each side, which is the closest estimate available without
// hand-measuring every template; the logo stays draggable so it can be nudged.
function bmPixelsPerInch(tpl, region) {
    if (!tpl || !tpl.length) return null;
    const flatInches = tpl.length + 2 * (tpl.height || 0);
    if (!(flatInches > 0)) return null;
    return (region.right - region.left) / flatInches;
}

// ── Logo upload ──

const bmDrop = document.getElementById('bmDropzone');
const bmInput = document.getElementById('bmLogoFile');

function bmAcceptLogo(file) {
    const msg = document.getElementById('bmMsg');
    if (!file) return;
    if (!/^image\/(png|jpeg|webp)$/.test(file.type)) {
        showAdminMsg(msg, 'Only PNG, JPG or WEBP files are accepted.', true);
        return;
    }
    bmLogoFile = file;
    bmLogoUrl = null;               // force a fresh cutout for the new file
    bmLogoVector = null;
    bmLogoAiNote = '';
    bmLogoAspect = 0;
    bmReadAspect(file).then(function (aspect) {
        if (bmLogoFile !== file) return;   // a newer upload has replaced this one
        bmLogoAspect = aspect;
        bmSyncLinkedSize('length');
    });
    bmDrop.classList.add('has-file');
    bmDrop.querySelector('.dropzone-text').innerHTML = '<strong>' + file.name + '</strong>';
    bmDrop.querySelector('.dropzone-sub').textContent = (file.size / 1048576).toFixed(2) + ' MB — click to choose another';
    showAdminMsg(msg, 'Ready. Press Generate Mockup.', false);
}

bmDrop.addEventListener('click', function () { bmInput.click(); });
bmDrop.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); bmInput.click(); }
});
bmInput.addEventListener('change', function () { bmAcceptLogo(this.files[0]); });
['dragenter', 'dragover'].forEach(function (evt) {
    bmDrop.addEventListener(evt, function (e) { e.preventDefault(); bmDrop.classList.add('dragging'); });
});
['dragleave', 'drop'].forEach(function (evt) {
    bmDrop.addEventListener(evt, function (e) { e.preventDefault(); bmDrop.classList.remove('dragging'); });
});
bmDrop.addEventListener('drop', function (e) {
    const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
    if (f) bmAcceptLogo(f);
});

// Reuses the same server-side cutout the other tabs use, so "background removed"
// means the same thing everywhere.
async function bmCutoutLogo(file) {
    const form = new FormData();
    form.append('logo', file);
    const res = await fetch(BACKEND_URL + '/remove-bg', { method: 'POST', body: form });
    if (!res.ok) throw new Error('Could not remove the logo background (' + res.status + ').');
    const blob = await res.blob();
    return await new Promise(function (resolve, reject) {
        const url = URL.createObjectURL(blob);
        const img = new Image();
        img.onload = function () {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            c.getContext('2d').drawImage(img, 0, 0);
            URL.revokeObjectURL(url);
            resolve(trimCanvasToVisibleBounds(c));   // from boxscript.js
        };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not read the cut-out logo.')); };
        img.src = url;
    });
}

// Runs the logo through the Convert pipeline rather than the plain background
// remover. That pipeline redraws the artwork as clean solid shapes, builds a
// mask from the result and only then traces it — which is a far better job than
// tracing the edges of whatever was uploaded, and it hands back both halves of
// what the Mockup tab needs: a clean picture to place, and the trace to put in
// the SVG download. The two are then the same artwork, not two attempts at it.
async function bmCleanLogoWithAi(file) {
    const form = new FormData();
    form.append('image', file);
    form.append('enhance', 'true');
    form.append('removeBackground', 'true');
    form.append('source', 'mockup');   // counted as part of a mockup, not as a Convert Logo conversion

    const res = await fetch(BACKEND_URL + '/api/convert/svg', {
        method: 'POST',
        headers: adminAuthHeaders(),
        body: form,
    });
    if (!res.ok) {
        let detail = '';
        try { detail = (await res.json()).error || ''; } catch (e) { /* status alone */ }
        throw new Error(detail || ('The AI redraw failed (' + res.status + ').'));
    }
    const data = await res.json();
    const meta = data.meta || {};
    if (!data.enhancedPng) {
        // The trace still came back, but of the original — so say so rather than
        // letting it pass for a redraw.
        const err = new Error(meta.aiEnhanceError || 'the AI redraw was skipped');
        err.svg = data.svg || null;
        throw err;
    }
    const ai = meta.aiEnhance || {};
    return {
        png: await bmTrimDataUrl(data.enhancedPng),
        svg: data.svg || null,
        note: 'AI redraw'
            + (ai.estimatedCostUsd != null ? ' (~$' + ai.estimatedCostUsd.toFixed(3) + ')' : '')
            + (ai.verified ? ' · wording checked' : ''),
    };
}

// Trims a data-URL image to its visible artwork. The AI redraw comes back on a
// fixed 1536x1024 (or 1024x1536) sheet with the logo somewhere inside it, so
// placing that sheet at "1 inch" made the artwork inside it smaller than an
// inch — the cut-out path was already trimmed this way, the redraw path was not.
function bmTrimDataUrl(dataUrl) {
    return new Promise(function (resolve, reject) {
        const img = new Image();
        img.onload = function () {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            c.getContext('2d').drawImage(img, 0, 0);
            try { resolve(trimCanvasToVisibleBounds(c)); }   // from boxscript.js
            catch (e) { resolve(dataUrl); }
        };
        img.onerror = function () { reject(new Error('Could not read the redrawn logo.')); };
        img.src = dataUrl;
    });
}

// A first reading of the logo's proportions, straight off the upload, so the
// breadth box can follow the length box before anything has been generated.
// Corrected from the placed artwork once a mockup exists.
function bmReadAspect(file) {
    return new Promise(function (resolve) {
        const url = URL.createObjectURL(file);
        const img = new Image();
        img.onload = function () {
            URL.revokeObjectURL(url);
            resolve(img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 0);
        };
        img.onerror = function () { URL.revokeObjectURL(url); resolve(0); };
        img.src = url;
    });
}

// The two size boxes behave like CorelDRAW's with the lock on: edit one and the
// other follows, so together they always describe a shape the logo can actually
// take. With the lock off they are independent, and the logo is stretched to fit.
function bmSyncLinkedSize(from) {
    if (!document.getElementById('bmKeepRatio').checked || !(bmLogoAspect > 0)) return;
    const len = document.getElementById('bmLogoLength');
    const bre = document.getElementById('bmLogoBreadth');
    const round2 = (v) => Math.round(v * 100) / 100;
    if (from === 'breadth') {
        const b = parseFloat(bre.value);
        if (b > 0) len.value = round2(b / bmLogoAspect);
    } else {
        const l = parseFloat(len.value);
        if (l > 0) bre.value = round2(l * bmLogoAspect);
    }
}

// Writes the logo's real printed size into the boxes, in inches on the die.
function bmShowPlacedSize(wIn, hIn) {
    const round2 = (v) => Math.round(v * 100) / 100;
    if (wIn > 0) document.getElementById('bmLogoLength').value = round2(wIn);
    if (hIn > 0) document.getElementById('bmLogoBreadth').value = round2(hIn);
}

// Reads the size back off the canvas after a drag-resize, so the boxes keep
// telling the truth rather than the number that was typed before the resize.
function bmFieldsFromCanvas() {
    if (!bmLogoObject || !bmLastRender || !(bmLastRender.ppi > 0)) return;
    const s = bmLastRender.scale;
    const wIn = (bmLogoObject.width * bmLogoObject.scaleX / s) / bmLastRender.ppi;
    const hIn = (bmLogoObject.height * bmLogoObject.scaleY / s) / bmLastRender.ppi;
    bmShowPlacedSize(wIn, hIn);
}

// With the lock on, the canvas is locked too: only the corner handles remain,
// and those scale both ways together. The side handles are what stretch a
// logo out of shape.
function bmApplyProportionLock() {
    if (!bmLogoObject) return;
    const locked = document.getElementById('bmKeepRatio').checked;
    bmLogoObject.setControlsVisibility({ ml: !locked, mr: !locked, mt: !locked, mb: !locked });
    if (bmCanvas) bmCanvas.requestRenderAll();
}

// Applies the printing colour: pixels
// below the alpha floor are cleared rather than painted, so a soft matte edge
// does not become a coloured haze.
function bmApplyPrintingColour(dataUrl, printing) {
    if (!printing || printing.toLowerCase() === 'none') return Promise.resolve(dataUrl);
    const rgb = colorMap[printing.toLowerCase()];
    if (!rgb) return Promise.resolve(dataUrl);
    return new Promise(function (resolve) {
        const img = new Image();
        img.onload = function () {
            const c = document.createElement('canvas');
            c.width = img.naturalWidth; c.height = img.naturalHeight;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const d = ctx.getImageData(0, 0, c.width, c.height);
            const px = d.data;
            for (let i = 0; i < px.length; i += 4) {
                if (px[i + 3] <= 24) { px[i + 3] = 0; continue; }
                px[i] = rgb[0]; px[i + 1] = rgb[1]; px[i + 2] = rgb[2];
            }
            ctx.putImageData(d, 0, 0);
            resolve(c.toDataURL('image/png'));
        };
        img.src = dataUrl;
    });
}

// Print wants 300 DPI. A raster die-line cannot be given detail it never had, so
// this only lifts vector templates — but for those it is the whole difference
// between a usable file and a soft one.
const BM_TARGET_DPI = 300;
const BM_MAX_RASTER = 4200;   // keeps a 15-inch sheet from becoming unworkable

function bmTargetPixels(tpl) {
    const flatInches = (tpl.length || 0) + 2 * (tpl.height || 0);
    if (!(flatInches > 0)) return tpl.pixelWidth || 1200;
    return Math.min(BM_MAX_RASTER, Math.max(tpl.pixelWidth || 0, Math.round(flatInches * BM_TARGET_DPI)));
}

// Rasterises a vector die-line at whatever size we ask for.
//
// The SVG is fetched as text and its width/height rewritten before it is handed
// to the browser, because an <img> rasterises an SVG at its own declared size and
// then scales that bitmap — drawing it larger on the canvas would just enlarge a
// small rendering. A viewBox is added when the file lacks one, or changing
// width/height resizes the canvas without scaling what is drawn on it. The blob
// is same-origin, so the canvas stays readable for the mask work.
async function bmLoadVectorTemplate(tpl, targetW, targetH) {
    const res = await fetch(BACKEND_URL + '/box-template-image/' + tpl.id);
    if (!res.ok) throw new Error('Could not load the die-line (' + res.status + ').');
    let text = await res.text();

    if (!/viewBox\s*=/i.test(text)) {
        text = text.replace(/<svg\b/i, '<svg viewBox="0 0 ' + (tpl.pixelWidth || targetW) + ' ' + (tpl.pixelHeight || targetH) + '"');
    }
    text = text.replace(/<svg\b([^>]*)>/i, function (m, attrs) {
        const cleaned = attrs
            .replace(/\s+width\s*=\s*(["'])[^"']*\1/i, '')
            .replace(/\s+height\s*=\s*(["'])[^"']*\1/i, '');
        return '<svg' + cleaned + ' width="' + targetW + '" height="' + targetH + '">';
    });

    const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
    try {
        return await new Promise(function (resolve, reject) {
            const img = new Image();
            img.onload = function () { resolve(img); };
            img.onerror = function () { reject(new Error('That SVG die-line could not be rendered.')); };
            img.src = url;
        });
    } finally {
        // Revoked after decode; the canvas keeps its own copy of the pixels.
        setTimeout(function () { URL.revokeObjectURL(url); }, 0);
    }
}

function bmLoadImage(src) {
    return new Promise(function (resolve, reject) {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = function () { resolve(img); };
        img.onerror = function () { reject(new Error('Could not load the template image.')); };
        img.src = src;
    });
}

// ── Generate ──

document.getElementById('bmGenerate').addEventListener('click', async function () {
    const msg = document.getElementById('bmMsg');
    const tpl = bmSelectedTemplate();
    const colour = document.getElementById('bmColor').value;
    const printing = document.getElementById('bmPrintColor').value;

    if (!tpl) { showAdminMsg(msg, 'Choose a box style and type first.', true); return; }
    if (!colour) { showAdminMsg(msg, 'Choose a box colour.', true); return; }
    if (!bmLogoFile) { showAdminMsg(msg, 'Upload a logo first.', true); return; }

    const wantLen = parseFloat(document.getElementById('bmLogoLength').value);
    const wantBre = parseFloat(document.getElementById('bmLogoBreadth').value);
    if (!(wantLen > 0) || !(wantBre > 0)) { showAdminMsg(msg, 'Enter a logo length and breadth in inches.', true); return; }

    this.disabled = true;
    const label = this.textContent;
    this.textContent = 'Generating…';
    showAdminMsg(msg, 'Removing the logo background and placing it…', false);

    try {
        if (!bmLogoUrl) {
            // Always redrawn, the way the Convert Logo tab does it. A logo goes
            // onto a box in one ink, and a photographed or gradient-filled one
            // traces into hundreds of colour slivers that will not ungroup —
            // which is no use to anyone opening the SVG in CorelDRAW. Redrawing
            // it as flat solid artwork first is what makes the trace one object
            // per shape; the printing colour is applied to that.
            showAdminMsg(msg, 'Redrawing the logo with AI and tracing it…', false);
            try {
                const cleaned = await bmCleanLogoWithAi(bmLogoFile);
                bmLogoUrl = cleaned.png;
                bmLogoVector = cleaned.svg;
                bmLogoAiNote = cleaned.note;
            } catch (aiErr) {
                // A failed redraw must not cost the user their mockup. Fall
                // back to the plain cut-out and say what happened.
                console.warn('AI logo clean-up unavailable:', aiErr.message);
                bmLogoVector = aiErr.svg || null;
                bmLogoAiNote = 'AI redraw unavailable (' + aiErr.message + ')';
                bmLogoUrl = await bmCutoutLogo(bmLogoFile);
            }
        }
        const coloured = await bmApplyPrintingColour(bmLogoUrl, printing);
        bmLogoSource = coloured;

        // Work at print resolution where the source allows it. A vector die-line
        // is rasterised to the size we actually want; a raster one is used as-is,
        // since enlarging it would only make a soft picture bigger.
        // A template that ships artwork per colour hands us the finished drawing;
        // there is nothing to tint. Otherwise we fall back to the white die-line
        // and colour it ourselves.
        const hasArtwork = Boolean(tpl.colors && tpl.colors[colour]);
        const rasterW = bmTargetPixels(tpl);
        const aspect = (tpl.pixelHeight && tpl.pixelWidth) ? tpl.pixelHeight / tpl.pixelWidth : 1;
        const imageUrl = BACKEND_URL + '/box-template-image/' + tpl.id
            + (hasArtwork ? '?color=' + encodeURIComponent(colour) : '');
        const tplImg = tpl.vector
            ? await bmLoadVectorTemplate(tpl, rasterW, Math.round(rasterW * aspect))
            : await bmLoadImage(imageUrl);

        const full = document.createElement('canvas');
        full.width = tplImg.naturalWidth || rasterW;
        full.height = tplImg.naturalHeight || Math.round(rasterW * aspect);
        const fullCtx = full.getContext('2d');
        if (!hasArtwork) {
            // White ground first. A vector die-line is line work on transparency,
            // and an unpainted canvas reads as rgb(0,0,0) — so every pixel looked
            // like ink, nothing was left for the fill to reach, and the whole
            // export came out solid dark. Printed artwork keeps its own
            // transparency instead, which is what makes the sheet drop away.
            fullCtx.fillStyle = '#ffffff';
            fullCtx.fillRect(0, 0, full.width, full.height);
        }
        fullCtx.drawImage(tplImg, 0, 0, full.width, full.height);

        const region = bmArtworkRegion(full);

        // A metallic card is loaded twice over: once as pixels the size of the
        // sheet, to colour the flat die-line, and once as an image the 3D paints
        // onto each face. A template that ships its own printed artwork has a
        // card already and takes neither.
        const texturePath = hasArtwork ? '' : bmSelectedTexture();
        let texturePixels = null;
        bmBoxTexture = null;
        if (texturePath) {
            try {
                texturePixels = await bmTexturePixels(texturePath, full.width, full.height);
                bmBoxTexture = await bmLoadImage(texturePath);
            } catch (texErr) {
                // Worth a mockup in the flat colour rather than no mockup.
                console.warn('Metallic card unavailable, using its flat colour:', texErr.message);
                texturePixels = null;
                bmBoxTexture = null;
            }
        }

        const layers = hasArtwork
            ? bmLayersFromArtwork(full)
            : bmRecolour(full, colour, region, texturePixels);
        if (!layers) throw new Error('Could not read that die-line.');

        // Measure the panels once here: the logo's inch scale, the quality note
        // and the 3D box all have to agree about how big this drawing is, and
        // deriving it twice is how they drift apart.
        const isSliding = bmIsSliding(tpl.styleLabel);
        const isFlapMagnetic = bmIsFlapMagnetic(tpl.styleLabel) && !isSliding;
        const faces = bmClassifyFaces(
            layers.panelBoxes,
            isFlapMagnetic ? bmPickFlapLid(layers.panelBoxes, region) : null
        );
        // Only a tray die's centre panel is the box's own footprint; see
        // bmDieGeometry.
        const geo = bmDieGeometry(tpl, faces, bmIsTopBottom(tpl.styleLabel) && !isFlapMagnetic && !isSliding);

        // Reveal the result first: a hidden element measures zero wide.
        document.getElementById('bmPlaceholder').style.display = 'none';
        document.getElementById('bmResultWrap').style.display = 'block';

        const wrap = document.querySelector('.bm-canvas-wrap');
        const styles = window.getComputedStyle(wrap);
        const inner = wrap.clientWidth
            - parseFloat(styles.paddingLeft || 0) - parseFloat(styles.paddingRight || 0);
        const displayWidth = Math.max(BM_CANVAS_MIN, Math.min(BM_CANVAS_MAX, Math.floor(inner) || BM_CANVAS_MIN));
        const scale = displayWidth / full.width;
        bmExportMultiplier = 1 / scale;
        const dispW = Math.round(full.width * scale);
        const dispH = Math.round(full.height * scale);

        if (!bmCanvas) {
            bmCanvas = new fabric.Canvas('bmCanvas', { preserveObjectStacking: true });
            // Live link to the 3D preview. 'moving'/'scaling' fire continuously,
            // so the repaint is throttled to a frame; 'modified' catches the
            // final position once the pointer is released.
            let queued = false;
            const follow = function () {
                if (queued) return;
                queued = true;
                requestAnimationFrame(function () { queued = false; bm3dSyncFromCanvas(); });
            };
            bmCanvas.on('object:moving', follow);
            bmCanvas.on('object:scaling', follow);
            bmCanvas.on('object:scaling', bmFieldsFromCanvas);
            bmCanvas.on('object:rotating', follow);
            bmCanvas.on('object:modified', bm3dSyncFromCanvas);
            bmCanvas.on('object:modified', bmFieldsFromCanvas);
        }
        bmCanvas.clear();
        bmCanvas.setDimensions({ width: dispW, height: dispH });
        bmCanvas.setBackgroundImage(full.toDataURL('image/png'), bmCanvas.renderAll.bind(bmCanvas), {
            scaleX: scale, scaleY: scale,
        });

        const logoImg = await bmLoadImage(coloured);
        bmLogoNatural = { w: logoImg.naturalWidth, h: logoImg.naturalHeight };
        if (bmLogoNatural.w > 0) bmLogoAspect = bmLogoNatural.h / bmLogoNatural.w;

        // The panel measures the box's own footprint, so it converts inches to
        // pixels exactly. Dividing the whole sheet by the length instead — the
        // old fallback — counts the walls as if they were part of the lid, which
        // on a depth-less name like "8x9" made a 1in logo 40% too big.
        const ppi = geo.pxPerIn || bmPixelsPerInch(tpl, region);
        let targetW;
        let sizeNote;   // reassigned once the placed breadth is known
        if (ppi) {
            targetW = wantLen * ppi * scale;
            sizeNote = wantLen + '×' + wantBre + ' in at ' + ppi.toFixed(0) + ' px/in';
        } else {
            // No usable size on the template, so fall back to a share of the panel
            // rather than guessing an inch scale that would be wrong.
            targetW = (region.right - region.left) * scale * 0.35;
            sizeNote = 'template has no size, placed at 35% of panel width';
        }
        const keepRatio = document.getElementById('bmKeepRatio').checked;
        const targetH = keepRatio
            ? targetW * (bmLogoNatural.h / bmLogoNatural.w)
            : wantBre * (ppi || 1) * scale;
        // What the breadth really is once placed. With the lock on it follows
        // the artwork, whatever the box said.
        const placedBre = keepRatio
            ? Math.round(wantLen * (bmLogoNatural.h / bmLogoNatural.w) * 100) / 100
            : wantBre;
        if (ppi) sizeNote = wantLen + '×' + placedBre + ' in at ' + ppi.toFixed(0) + ' px/in';

        // Start the logo on the panel the print goes on. The middle of the sheet
        // is only the middle of the lid on a cross-shaped tray die; a flap
        // magnetic die is a vertical strip of five panels, and its centre is the
        // base, so the logo opened on the wrong face of the box every time.
        const lidPanel = faces && faces.top;
        const startX = lidPanel ? lidPanel.cx : (region.left + region.right) / 2;
        const startY = lidPanel ? lidPanel.cy : (region.top + region.bottom) / 2;

        // Waited for, not fired and forgotten. fabric.Image.fromURL is
        // asynchronous, and everything below reads bmLogoObject to work out
        // where the logo sits — so left to race, the 3D was built from whatever
        // the LAST run had left behind, and only came right when you touched the
        // logo and the live sync recomputed it.
        bmLogoObject = null;
        const logoObj = await new Promise(function (resolve, reject) {
            fabric.Image.fromURL(coloured, function (obj) {
                if (obj) resolve(obj);
                else reject(new Error('The cleaned-up logo could not be loaded.'));
            });
        });
        logoObj.set({
            left: startX * scale,
            top: startY * scale,
            originX: 'center',
            originY: 'center',
            scaleX: targetW / bmLogoNatural.w,
            scaleY: targetH / bmLogoNatural.h,
            cornerColor: '#2563eb',
            borderColor: '#2563eb',
            transparentCorners: false,
        });
        bmLogoObject = logoObj;
        bmCanvas.add(logoObj);
        bmCanvas.setActiveObject(logoObj);
        bmApplyProportionLock();
        bmShowPlacedSize(wantLen, placedBre);
        bmCanvas.renderAll();

        const printRgb = colorMap[(printing || '').toLowerCase()];
        bmLastRender = {
            panelMask: layers.panelMask,
            inkMask: layers.inkMask,
            width: full.width,
            height: full.height,
            boxColor: layers.boxColour || colour,
            inkColor: layers.ink,
            printColor: printRgb
                ? '#' + printRgb.map(function (n) { return n.toString(16).padStart(2, '0'); }).join('')
                : null,
            scale: scale,
            ppi: ppi || 0,
            // Whether the PNG can be rebuilt sharper than the die's own pixels.
            // Only a white template that was tinted here can: its panels and lines
            // are the two masks above, so they can be redrawn at any size. A
            // template that shipped already printed, or a vector one, is at print
            // resolution to begin with and keeps the ordinary export.
            sharpBase: !hasArtwork && !tpl.vector && Boolean(layers.lum),
            // A die supplied already printed draws its cut lines in its own colour
            // everywhere; a white template tinted here draws lettering on the bare
            // sheet dark. The 4K PNG needs to know which.
            artwork: Boolean(hasArtwork),
            lum: layers.lum || null,
            // Recorded as the mockup was made, not read back off the form when
            // the download is clicked — the dropdowns can be changed afterwards,
            // and a caption that disagreed with the drawing above it would be
            // worse than none at all.
            caption: [
                'Box size - ' + (tpl.sizeLabel || '-'),
                'Box Type - ' + (tpl.typeLabel || tpl.styleLabel || '-'),
                'Box colour - ' + (bmSelectedColourName() || colour || '-'),
                'Printing Colour - ' + bmSelectedPrintingName(),
            ],
        };

        // Quality is worth stating rather than leaving to be discovered on the
        // printer: the number here is what the download is actually worth.
        const flatInches = (tpl.length || 0) + 2 * (tpl.height || 0);
        const dpi = geo.pxPerIn
            ? Math.round(geo.pxPerIn)
            : (flatInches > 0 ? Math.round(full.width / flatInches) : null);

        const colourName = bmSelectedColourName() || colour;
        document.getElementById('bmMeta').textContent =
            tpl.styleLabel + (tpl.typeLabel ? ' · ' + tpl.typeLabel : '') + ' · ' + colourName
            + ' · ' + sizeNote
            + (dpi ? ' · ' + dpi + ' DPI' + (tpl.vector ? ' vector' : (dpi < 200 ? ' — upload the SVG die-line for print quality' : '')) : '')
            + (bmLogoAiNote ? ' · ' + bmLogoAiNote : '')
            + (bmLogoVector ? ' · logo traced from the redraw' : '')
            + ' · drag or resize the logo to adjust';

        // Fold the same box in 3D. The logo is sized as a fraction of the lid so
        // it stays true to the inches entered, not to the die-line's pixels.
        try {
            // Straight off the drawing, so the lid in 3D is the same rectangle
            // as the panel on the flat mockup — including its orientation. The
            // logo is placed as a fraction of that panel, so the moment the two
            // disagree the logo lands squashed and in the wrong spot.
            const lidL = geo.length || 0;
            const lidW = geo.width || 0;
            const boxH = geo.height || 0;
            const sliding = isSliding;
            const flapMagnetic = isFlapMagnetic;
            const twoPiece = bmIsTopBottom(tpl.styleLabel) && !flapMagnetic && !sliding;
            const allow = twoPiece ? BM_LID_ALLOWANCE : 0;
            const logoWIn = wantLen;
            const logoHIn = placedBre;

            // Everything the live position update needs, so dragging the logo does
            // not have to re-derive the geometry. The panel map is the important
            // part: it is what lets a logo dragged onto a side wing appear on
            // that wall rather than being pinned to the lid.
            bm3dContext = { scale: scale, faces: faces };

            const placement = bm3dLogoPlacement();
            bmRender3D(
                { length: lidL || 2, width: lidW || 2, height: boxH || 1 },
                layers.boxColour || colour,
                logoImg,
                placement,
                { separateLid: twoPiece, flapMagnetic: flapMagnetic, sliding: sliding }
            );
            const faceName = bmFaceName(placement.face, sliding);
            document.getElementById('bm3dMeta').textContent = (lidL && lidW)
                ? lidL + '×' + lidW + '×' + (boxH || 0)
                  + (geo.depthFromDie ? ' (depth read off the die-line)' : '')
                  + (geo.shapeFromDie ? ' (shape read off the die-line)' : '')
                  + ' in · logo on ' + faceName + ' at '
                  + logoWIn.toFixed(2) + '×' + logoHIn.toFixed(2) + ' in'
                  + (sliding
                      ? ' · the tray slides out of the sleeve along the ' + lidL + ' in side'
                      : flapMagnetic
                          ? ' · the lid swings over from the back and the magnet flap holds it shut'
                          : (twoPiece ? ' · lid covers the base, ' + BM_LID_ALLOWANCE + ' in oversize to clear it' : ''))
                : 'This template has no size on it, so the proportions are approximate.';
        } catch (err) {
            // A 3D failure must not cost the user the mockup they just made.
            console.warn('3D preview unavailable:', err);
            document.getElementById('bm3dStage').style.display = 'none';
            document.getElementById('bm3dPlaceholder').style.display = 'flex';
            document.getElementById('bm3dMeta').textContent = '3D preview unavailable in this browser.';
        }
        showAdminMsg(msg, 'Done — drag the logo if it needs nudging, then download.', false);
        trackUsage('mockup', bmUsageDetail());
    } catch (err) {
        showAdminMsg(msg, err.message, true);
    } finally {
        this.disabled = false;
        this.textContent = label;
    }
});

// ── Print-resolution PNG ──
//
// The ordinary export is the die at its own resolution. That is fine for a die
// drawn at print resolution and hopeless for one that is not: the legacy Ring Box
// template is 524px wide (105 px/in), so its PNG came out 524px wide, the
// one-inch logo was squeezed into about 105 of them, and zooming showed it.
//
// Scaling that picture up cannot help — the detail was never in it. What CAN be
// redrawn sharply are the two things the picture is made of. The panels and the
// cut lines already exist as masks at the die's resolution (the vector download
// traces them), so here each is enlarged and its edge re-sharpened to about one
// pixel, rather than left as the wide soft ramp that plain enlargement gives.
// And the logo is drawn from its own full-resolution source rather than from the
// ~105px it occupies on the die.
const BM_PRINT_PPI = 300;
const BM_EXPORT_MAX_SIDE = 9000;
const BM_EXPORT_MAX_PIXELS = 24e6;   // keeps the per-pixel work and memory bounded

// How much to enlarge the die by, or 1 when there is nothing to gain: already at
// print resolution, no inch scale to judge by, or not a die that can be redrawn.
function bmSharpFactor() {
    const r = bmLastRender;
    if (!r || !r.sharpBase || !(r.ppi > 0) || !(r.scale > 0)) return 1;
    if (!/^#[0-9a-f]{6}$/i.test(r.boxColor || '') || !/^#[0-9a-f]{6}$/i.test(r.inkColor || '')) return 1;
    let k = BM_PRINT_PPI / r.ppi;
    if (k <= 1.05) return 1;
    k = Math.min(k,
        BM_EXPORT_MAX_SIDE / Math.max(r.width, r.height),
        Math.sqrt(BM_EXPORT_MAX_PIXELS / (r.width * r.height)));
    return k > 1.05 ? k : 1;
}

// A black-on-white mask, enlarged, as a 0..1 coverage per output pixel. Bilinear
// enlargement turns a hard edge into a ramp k pixels wide; pushing the contrast
// up by k squeezes that ramp back to about one pixel, which is what an
// anti-aliased edge looks like. A one-pixel line comes out k pixels wide — its
// true scaled width — instead of a blur.
function bmMaskCoverage(mask, W, H, k) {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(mask, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    const out = new Float32Array(W * H);
    const gain = Math.max(1.5, k);
    for (let p = 0; p < out.length; p++) {
        const a = (1 - px[p * 4] / 255 - 0.5) * gain + 0.5;
        out[p] = a < 0 ? 0 : (a > 1 ? 1 : a);
    }
    return out;
}

// The cut lines and lettering, enlarged from the template's own grey levels.
//
// Enlarged smoothly, a grey-level edge stays a faithful edge: its anti-aliasing
// says where the boundary really was to a fraction of a pixel, and pushing the
// contrast back up afterwards re-sharpens it without inventing a wobble. The
// pivot sits a little below the middle so a one-pixel hairline, whose grey never
// reaches full black, is kept rather than fading out — at the cost of edges
// standing a fraction of a pixel proud, which is far less than the binary mask's
// thresholding cost.
const BM_INK_PIVOT = 0.4;

function bmToneCoverage(lum, w0, h0, W, H, k) {
    const src = document.createElement('canvas');
    src.width = w0; src.height = h0;
    const sctx = src.getContext('2d');
    const img = sctx.createImageData(w0, h0);
    for (let p = 0; p < lum.length; p++) {
        const v = lum[p];
        const i = p * 4;
        img.data[i] = v; img.data[i + 1] = v; img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    sctx.putImageData(img, 0, 0);

    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, W, H);
    const px = ctx.getImageData(0, 0, W, H).data;
    const out = new Float32Array(W * H);
    const gain = Math.max(1.5, k);
    for (let p = 0; p < out.length; p++) {
        const a = (1 - px[p * 4] / 255 - BM_INK_PIVOT) * gain + 0.5;
        out[p] = a < 0 ? 0 : (a > 1 ? 1 : a);
    }
    return out;
}

// Draws an image at a size far below its own without the aliasing a single big
// downscale gives: halve until within a factor of two of the target, then finish.
function bmDrawSharp(ctx, img, dx, dy, dw, dh) {
    let src = img;
    let sw = img.naturalWidth || img.width;
    let sh = img.naturalHeight || img.height;
    while (sw / 2 >= dw && sh / 2 >= dh) {
        const c = document.createElement('canvas');
        c.width = Math.max(1, Math.round(sw / 2));
        c.height = Math.max(1, Math.round(sh / 2));
        const x = c.getContext('2d');
        x.imageSmoothingEnabled = true;
        x.imageSmoothingQuality = 'high';
        x.drawImage(src, 0, 0, c.width, c.height);
        src = c; sw = c.width; sh = c.height;
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, dx, dy, dw, dh);
}

// The die and logo at print resolution as a PNG data URL, or null when the
// ordinary export is already as good as it can be.
async function bmSharpExport() {
    const r = bmLastRender;
    const k = bmSharpFactor();
    if (k <= 1) return null;

    const W = Math.round(r.width * k);
    const H = Math.round(r.height * k);
    const panelA = bmMaskCoverage(r.panelMask, W, H, k);
    const inkA = bmToneCoverage(r.lum, r.width, r.height, W, H, k);
    const box = bmHex(r.boxColor);
    const inkIn = bmHex(r.inkColor);

    // A metallic card across the whole sheet, as the ordinary path does.
    let tex = null;
    if (bmBoxTexture) {
        const tc = document.createElement('canvas');
        tc.width = W; tc.height = H;
        const tctx = tc.getContext('2d', { willReadFrequently: true });
        const cover = Math.max(W / bmBoxTexture.naturalWidth, H / bmBoxTexture.naturalHeight);
        const tw = bmBoxTexture.naturalWidth * cover, th = bmBoxTexture.naturalHeight * cover;
        tctx.imageSmoothingQuality = 'high';
        tctx.drawImage(bmBoxTexture, (W - tw) / 2, (H - th) / 2, tw, th);
        tex = tctx.getImageData(0, 0, W, H).data;
    }

    // Panels in the card colour, cut lines over them. A line inside a panel takes
    // the ink chosen for that card (light on a dark box); the caption and any line
    // out on the bare sheet is always the dark ink, as on the ordinary export.
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const image = ctx.createImageData(W, H);
    const o = image.data;
    for (let p = 0; p < W * H; p++) {
        const pa = panelA[p];
        const ia = inkA[p];
        if (pa <= 0 && ia <= 0) continue;
        const i = p * 4;
        const pr = tex ? tex[i] : box[0];
        const pg = tex ? tex[i + 1] : box[1];
        const pb = tex ? tex[i + 2] : box[2];
        const ir = 26 + (inkIn[0] - 26) * pa;
        const ig = 26 + (inkIn[1] - 26) * pa;
        const ib = 26 + (inkIn[2] - 26) * pa;
        const a = ia + pa * (1 - ia);
        if (a <= 0) continue;
        o[i]     = (ir * ia + pr * pa * (1 - ia)) / a;
        o[i + 1] = (ig * ia + pg * pa * (1 - ia)) / a;
        o[i + 2] = (ib * ia + pb * pa * (1 - ia)) / a;
        o[i + 3] = Math.round(a * 255);
    }
    ctx.putImageData(image, 0, 0);

    // The logo, wherever it has been dragged and however it has been resized or
    // turned, drawn from its own pixels. The canvas coordinates are the on-screen
    // ones, so they convert through the die's pixels to this size.
    const logo = bmLogoObject;
    const el = logo && logo.getElement ? logo.getElement() : null;
    if (el) {
        const f = k / r.scale;
        const w = logo.width * logo.scaleX * f;
        const h = logo.height * logo.scaleY * f;
        ctx.save();
        ctx.translate(logo.left * f, logo.top * f);
        ctx.rotate(((logo.angle || 0) * Math.PI) / 180);
        bmDrawSharp(ctx, el, -w / 2, -h / 2, w, h);
        ctx.restore();
    }
    return canvas.toDataURL('image/png');
}

// ── 4K PNG, drawn from the vector artwork ──
//
// A PNG built from the die's pixels can only be as sharp as those pixels, and any
// enlargement of them shows at zoom. So the PNG is now drawn the way the SVG
// download is made — the die's panels and cut lines traced into curves on the
// server, the logo from its own vector trace — and those curves are rendered at
// 4K-class resolution. Every edge is then computed at the output size rather than
// enlarged into it: crisp at the resolution of the file itself.
//
// The look is kept exactly as the ordinary PNG: panels in the card colour (or the
// metallic card), cut lines light on a dark box, the template's own lettering dark
// on the bare sheet, the logo in the printing colour at its placed size and angle.
const BM_PNG_TARGET_PPI = 600;       // twice print resolution
const BM_PNG_MIN_LONG_SIDE = 4096;   // "4K" even on the smallest box
const BM_PNG_MAX_SIDE = 8192;
const BM_PNG_MAX_PIXELS = 24e6;      // bounds the browser's memory: several layers of this

// How much larger than the die's own pixels the PNG is drawn. Never below 1.
function bmVectorPngFactor(r) {
    const longSide = Math.max(r.width, r.height);
    let k = Math.max(1, BM_PNG_MIN_LONG_SIDE / longSide, r.ppi > 0 ? BM_PNG_TARGET_PPI / r.ppi : 1);
    // The caption band adds roughly a fifth to the height; leave room for it.
    k = Math.min(k,
        BM_PNG_MAX_SIDE / (longSide * 1.25),
        Math.sqrt(BM_PNG_MAX_PIXELS / (r.width * r.height * 1.25)));
    return Math.max(1, k);
}

// A 0..1 coverage map as the black-on-white mask the tracer takes.
function bmCoverageMask(cov, W, H) {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const x = c.getContext('2d');
    const im = x.createImageData(W, H);
    for (let p = 0; p < W * H; p++) {
        const v = cov[p] >= 0.5 ? 0 : 255;
        const i = p * 4;
        im.data[i] = v; im.data[i + 1] = v; im.data[i + 2] = v; im.data[i + 3] = 255;
    }
    x.putImageData(im, 0, 0);
    return c;
}

function bmLoadSvgImage(text) {
    return new Promise(function (resolve, reject) {
        const url = URL.createObjectURL(new Blob([text], { type: 'image/svg+xml' }));
        const img = new Image();
        img.onload = function () { URL.revokeObjectURL(url); resolve(img); };
        img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not draw the vector artwork.')); };
        img.src = url;
    });
}

// One named layer of the traced die, rendered at W x H.
async function bmSvgLayer(svgText, keepId, W, H, into) {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const root = doc.documentElement;
    [...root.children].forEach(function (el) {
        if (el.tagName.toLowerCase() === 'g' && el.getAttribute('id') !== keepId) el.remove();
    });
    root.setAttribute('width', String(W));
    root.setAttribute('height', String(H));
    const img = await bmLoadSvgImage(new XMLSerializer().serializeToString(doc));
    const c = into || document.createElement('canvas');
    c.width = W; c.height = H;   // also clears a reused canvas
    c.getContext('2d').drawImage(img, 0, 0, W, H);
    return c;
}

// The logo's own vector trace, cropped to its ink and painted in the printing
// colour, ready to draw at w x h — or null, in which case the raster is used.
//
// Only a one-colour trace qualifies. A colour trace is stacked shapes, light
// details sitting on top of the fill; painting every shape in one ink would fill
// the details in. And the trace covers the whole sheet it was made from, margins
// and all, while the placed logo is trimmed to its ink — so it is cropped to match.
async function bmLogoVectorImage(w, h) {
    if (!bmLogoVector) return null;
    const fills = new Set((bmLogoVector.match(/fill="(?!none")[^"]*"/gi) || []).map(function (f) { return f.toLowerCase(); }));
    if (fills.size !== 1) return null;
    let text = bmLogoVector;
    const ink = bmLastRender && bmLastRender.printColor;
    if (ink) text = text.replace(/fill="(?!none")[^"]*"/gi, 'fill="' + ink + '"');

    const doc = new DOMParser().parseFromString(text, 'image/svg+xml');
    const root = doc.documentElement;
    const vb = (root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    if (vb.length !== 4 || !(vb[2] > 0) || !(vb[3] > 0)) return null;

    // Find the ink by rendering once, small.
    const probeLong = 1000;
    const ps = probeLong / Math.max(vb[2], vb[3]);
    const pw = Math.max(1, Math.round(vb[2] * ps)), ph = Math.max(1, Math.round(vb[3] * ps));
    root.setAttribute('width', String(pw)); root.setAttribute('height', String(ph));
    const probe = await bmLoadSvgImage(new XMLSerializer().serializeToString(doc));
    const pc = document.createElement('canvas');
    pc.width = pw; pc.height = ph;
    const px = pc.getContext('2d', { willReadFrequently: true });
    px.drawImage(probe, 0, 0, pw, ph);
    const d = px.getImageData(0, 0, pw, ph).data;
    let x0 = pw, y0 = ph, x1 = -1, y1 = -1;
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
        if (d[(y * pw + x) * 4 + 3] > 12) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    }
    if (x1 < x0) return null;
    const cx = vb[0] + x0 / ps, cy = vb[1] + y0 / ps;
    const cw = (x1 - x0 + 1) / ps, ch = (y1 - y0 + 1) / ps;
    root.setAttribute('viewBox', cx + ' ' + cy + ' ' + cw + ' ' + ch);
    root.setAttribute('preserveAspectRatio', 'none');
    root.setAttribute('width', String(Math.max(1, Math.round(w))));
    root.setAttribute('height', String(Math.max(1, Math.round(h))));
    return bmLoadSvgImage(new XMLSerializer().serializeToString(doc));
}

// The whole PNG, from vectors, as a data URL with its caption already on it.
async function bmVectorPng() {
    const r = bmLastRender;
    if (!r || !r.panelMask || !r.inkMask) return null;
    const k = bmVectorPngFactor(r);

    // A die below print resolution is traced from an enlarged copy of its masks,
    // so the curves follow its edges to a fraction of a pixel. The cut lines come
    // from the template's grey levels rather than its binary mask, which would
    // trace every stair-step of a low-resolution edge.
    const m = (r.lum && r.ppi > 0 && r.ppi < 300)
        ? Math.max(1, Math.min(3, Math.ceil(300 / r.ppi), Math.floor(4000 / Math.max(r.width, r.height))))
        : 1;
    const mw = r.width * m, mh = r.height * m;
    const panelMask = m > 1 ? bmCoverageMask(bmMaskCoverage(r.panelMask, mw, mh, m), mw, mh) : r.panelMask;
    const inkMask = r.lum ? bmCoverageMask(bmToneCoverage(r.lum, r.width, r.height, mw, mh, m), mw, mh) : r.inkMask;

    const form = new FormData();
    form.append('panelMask', await bmCanvasToBlob(panelMask), 'panel.png');
    form.append('inkMask', await bmCanvasToBlob(inkMask), 'ink.png');
    form.append('width', String(mw));
    form.append('height', String(mh));
    form.append('boxColor', r.boxColor);
    form.append('inkColor', r.inkColor);
    const captionLines = bmCaptionLines();
    if (captionLines.length) form.append('caption', captionLines.join('\n'));
    const res = await fetch(BACKEND_URL + '/api/mockup/svg', { method: 'POST', headers: adminAuthHeaders(), body: form });
    const data = await res.json().catch(function () { return {}; });
    if (!res.ok || !data.svg) throw new Error(data.error || 'vector trace failed (' + res.status + ')');

    const vb = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(data.svg);
    if (!vb) throw new Error('the traced file had no size');
    const sc = k / m;
    const W = Math.round(parseFloat(vb[1]) * sc);
    const H = Math.round(parseFloat(vb[2]) * sc);

    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const ctx = out.getContext('2d');

    // Panels, in the card colour or the metallic card itself.
    const panels = await bmSvgLayer(data.svg, 'box-panels', W, H);
    const tmp = document.createElement('canvas');
    if (bmBoxTexture) {
        tmp.width = W; tmp.height = H;
        const t = tmp.getContext('2d');
        const cover = Math.max(W / bmBoxTexture.naturalWidth, H / bmBoxTexture.naturalHeight);
        const tw = bmBoxTexture.naturalWidth * cover, th = bmBoxTexture.naturalHeight * cover;
        t.imageSmoothingQuality = 'high';
        t.drawImage(bmBoxTexture, (W - tw) / 2, (H - th) / 2, tw, th);
        t.globalCompositeOperation = 'destination-in';
        t.drawImage(panels, 0, 0);
        ctx.drawImage(tmp, 0, 0);
    } else {
        ctx.drawImage(panels, 0, 0);
    }

    // Cut lines. On a die supplied already printed, every line is in the artwork's
    // own line colour, exactly as the traced layer has it: its panel mask leaves
    // the lines out, so splitting by it would call every line "off the panel" and
    // paint them all dark. On a white template tinted here, lines crossing a panel
    // take the card's ink and the template's lettering on the bare sheet is dark.
    const lines = await bmSvgLayer(data.svg, 'cut-lines', W, H);
    if (r.artwork) {
        ctx.drawImage(lines, 0, 0);
    } else {
    tmp.width = W; tmp.height = H;
    let t = tmp.getContext('2d');
    t.drawImage(lines, 0, 0);
    t.globalCompositeOperation = 'destination-in';
    t.drawImage(panels, 0, 0);
    ctx.drawImage(tmp, 0, 0);
    tmp.width = W;   // clears it
    t = tmp.getContext('2d');
    t.drawImage(lines, 0, 0);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = BM_CAPTION_INK;
    t.fillRect(0, 0, W, H);
    t.globalCompositeOperation = 'destination-out';
    t.drawImage(panels, 0, 0);
    ctx.drawImage(tmp, 0, 0);
    }
    lines.width = 1; tmp.width = 1;

    // The logo, where it sits now and at its angle, from its vector where it has
    // a clean one and from its full-resolution pixels where it does not.
    const logo = bmLogoObject;
    if (logo) {
        const f = k / r.scale;
        const w = logo.width * logo.scaleX * f;
        const h = logo.height * logo.scaleY * f;
        let vec = null;
        try { vec = await bmLogoVectorImage(w, h); } catch (vErr) { vec = null; }
        ctx.save();
        ctx.translate(logo.left * f, logo.top * f);
        ctx.rotate(((logo.angle || 0) * Math.PI) / 180);
        if (vec) ctx.drawImage(vec, -w / 2, -h / 2, w, h);
        else if (logo.getElement) bmDrawSharp(ctx, logo.getElement(), -w / 2, -h / 2, w, h);
        ctx.restore();
    }

    // The caption, already set out by the server under the die.
    if (captionLines.length) {
        const cap = await bmSvgLayer(data.svg, 'caption', W, H, panels);
        ctx.drawImage(cap, 0, 0);
    }
    panels.width = 1;
    return out.toDataURL('image/png');
}

// The caption printed under every download. Sized against the drawing's own
// width so it reads the same on a 1,500px ring box and a 5,600px haram box, and
// set in the same dark the cut lines are drawn in — the band around the die is
// transparent, so a light colour would vanish on white paper.
const BM_CAPTION_SCALE = 0.022;     // of the drawing's width
const BM_CAPTION_INK = '#1a1a1a';

// The logo's printed size, read off the canvas at the moment of download. The
// other caption lines are recorded when the mockup is generated, because the
// dropdowns can be changed afterwards without changing the drawing. The logo is
// the opposite case: it can be dragged and resized after generating, and that
// DOES change the drawing — so the number the file carries has to be the size
// of the logo that is actually in it.
function bmLogoSizeLine() {
    if (!bmLogoObject || !bmLastRender || !(bmLastRender.ppi > 0) || !(bmLastRender.scale > 0)) return '';
    const s = bmLastRender.scale;
    const wIn = (bmLogoObject.width * bmLogoObject.scaleX / s) / bmLastRender.ppi;
    const hIn = (bmLogoObject.height * bmLogoObject.scaleY / s) / bmLastRender.ppi;
    if (!(wIn > 0) || !(hIn > 0)) return '';
    const round2 = (v) => Math.round(v * 100) / 100;
    return 'Logo size - ' + round2(wIn) + ' x ' + round2(hIn) + ' in';
}

// Everything printed under the die-line: what was generated, plus the logo as it
// is right now.
function bmCaptionLines() {
    const lines = (bmLastRender && bmLastRender.caption) ? bmLastRender.caption.slice() : [];
    const logo = bmLogoSizeLine();
    if (logo) lines.push(logo);
    return lines;
}

function bmCaptionMetrics(width, lines) {
    const size = Math.max(11, Math.round(width * BM_CAPTION_SCALE));
    const lead = Math.round(size * 1.38);
    const pad = Math.round(size * 0.9);
    return { size, lead, pad, band: pad * 2 + lead * lines.length };
}

document.getElementById('bmDownload').addEventListener('click', async function () {
    if (!bmCanvas) return;
    bmCanvas.discardActiveObject();
    bmCanvas.renderAll();
    const button = this;
    const label = button.textContent;
    button.disabled = true;
    button.textContent = 'Rendering 4K…';
    try {
    // Drawn from the vector artwork at 4K-class resolution (see bmVectorPng).
    // If the server trace is unreachable, fall back to the pixel exports: the
    // print-resolution rebuild for a low-resolution die, then the die as it is.
    // Neither failure may cost the download.
    let url = null;
    let captioned = false;
    try {
        url = await bmVectorPng();
        captioned = Boolean(url);
    } catch (vecErr) {
        console.warn('4K vector render unavailable, using the pixel export:', vecErr.message);
    }
    if (!url) {
        try {
            url = await bmSharpExport();
        } catch (sharpErr) {
            console.warn('Print-resolution export unavailable, using the die resolution:', sharpErr.message);
        }
    }
    if (!url) url = bmCanvas.toDataURL({ format: 'png', multiplier: bmExportMultiplier });
    const tpl = bmSelectedTemplate();
    const lines = captioned ? [] : bmCaptionLines();

    let out = url;
    if (lines.length) {
        try {
            const img = await bmLoadImage(url);
            const m = bmCaptionMetrics(img.naturalWidth, lines);
            const c = document.createElement('canvas');
            c.width = img.naturalWidth;
            c.height = img.naturalHeight + m.band;
            const ctx = c.getContext('2d');
            ctx.drawImage(img, 0, 0);
            ctx.fillStyle = BM_CAPTION_INK;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'alphabetic';
            ctx.font = '600 ' + m.size + 'px Helvetica, Arial, sans-serif';
            lines.forEach(function (line, i) {
                ctx.fillText(line, c.width / 2, img.naturalHeight + m.pad + m.lead * (i + 1) - m.lead * 0.28);
            });
            out = c.toDataURL('image/png');
        } catch (capErr) {
            // The mockup itself is worth more than the caption under it.
            console.warn('Caption skipped:', capErr.message);
        }
    }

    const a = document.createElement('a');
    a.href = out;
    a.download = (tpl ? tpl.id : 'mockup') + '-mockup.png';
    a.click();
    trackUsage('download', Object.assign({ what: 'mockup-png' }, bmUsageDetail()));
    } finally {
        button.disabled = false;
        button.textContent = label;
    }
});

// Vector export. Each layer is traced separately on the server and returned as
// individually selectable paths, so the file opens in CorelDRAW as real curves
// that can be ungrouped — not a PNG in an SVG wrapper.
function bmCanvasToBlob(canvas) {
    return new Promise(function (resolve) { canvas.toBlob(resolve, 'image/png'); });
}

function bmDataUrlToBlob(dataUrl) {
    const [head, body] = dataUrl.split(',');
    const mime = /:(.*?);/.exec(head)[1];
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
}

document.getElementById('bmDownloadSvg').addEventListener('click', async function () {
    const msg = document.getElementById('bmMsg');
    if (!bmLastRender) { showAdminMsg(msg, 'Generate a mockup first.', true); return; }

    this.disabled = true;
    const label = this.textContent;
    this.textContent = 'Tracing…';
    showAdminMsg(msg, 'Tracing the die-line and logo into vector paths…', false);

    try {
        const form = new FormData();
        form.append('panelMask', await bmCanvasToBlob(bmLastRender.panelMask), 'panel.png');
        form.append('inkMask', await bmCanvasToBlob(bmLastRender.inkMask), 'ink.png');
        form.append('width', String(bmLastRender.width));
        form.append('height', String(bmLastRender.height));
        form.append('boxColor', bmLastRender.boxColor);
        form.append('inkColor', bmLastRender.inkColor);
        if (bmLastRender.printColor) form.append('printColor', bmLastRender.printColor);
        const captionLines = bmCaptionLines();
        if (captionLines.length) form.append('caption', captionLines.join('\n'));

        // Take the placement off the canvas, not from the form: the logo may have
        // been dragged or resized since it was generated.
        if (bmLogoObject && bmLogoSource) {
            const s = bmLastRender.scale;
            const w = bmLogoObject.width * bmLogoObject.scaleX;
            const h = bmLogoObject.height * bmLogoObject.scaleY;
            form.append('logo', bmDataUrlToBlob(bmLogoSource), 'logo.png');
            // The Convert pipeline's own trace, where there is one. The backend
            // uses it in place of re-tracing the placed bitmap, so the vector on
            // the box is the same artwork the Convert tab would give you.
            if (bmLogoVector) {
                form.append('logoSvg', new Blob([bmLogoVector], { type: 'image/svg+xml' }), 'logo.svg');
            }
            form.append('logoX', String((bmLogoObject.left - w / 2) / s));
            form.append('logoY', String((bmLogoObject.top - h / 2) / s));
            form.append('logoW', String(w / s));
            form.append('logoH', String(h / s));
        }

        const res = await fetch(BACKEND_URL + '/api/mockup/svg', {
            method: 'POST', headers: adminAuthHeaders(), body: form,
        });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || 'Vector export failed (' + res.status + ').');

        const tpl = bmSelectedTemplate();
        const blob = new Blob([data.svg], { type: 'image/svg+xml' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = (tpl ? tpl.id : 'mockup') + '-mockup.svg';
        a.click();
        URL.revokeObjectURL(url);
        trackUsage('download', Object.assign({ what: 'mockup-svg' }, bmUsageDetail()));

        const objects = (data.svg.match(/<path/g) || []).length;
        showAdminMsg(msg, 'Vector downloaded — ' + objects + ' separate objects, ungroup in CorelDRAW to edit them.', false);
    } catch (err) {
        showAdminMsg(msg, err.message, true);
    } finally {
        this.disabled = false;
        this.textContent = label;
    }
});

document.getElementById('bmStyle').addEventListener('change', function () {
    bmRefreshTypeOptions();
    bmSyncColoursToTemplate();
});
document.getElementById('bmType').addEventListener('change', bmSyncColoursToTemplate);

document.getElementById('bmLogoLength').addEventListener('input', function () { bmSyncLinkedSize('length'); });
document.getElementById('bmLogoBreadth').addEventListener('input', function () { bmSyncLinkedSize('breadth'); });
document.getElementById('bmKeepRatio').addEventListener('change', function () {
    bmSyncLinkedSize('length');
    bmApplyProportionLock();
});


document.getElementById('bmGoUpload').addEventListener('click', function () {
    const d = document.getElementById('bmTplDetails');
    d.open = true;
    d.scrollIntoView({ behavior: 'smooth', block: 'center' });
});

// ── Template management ──

function bmRenderTemplateList() {
    const wrap = document.getElementById('bmTplList');
    if (!bmTemplates.length) {
        wrap.innerHTML = '<p class="convert-advanced-hint">No die-lines uploaded yet.</p>';
        return;
    }
    wrap.innerHTML = '';
    bmTemplates.forEach(function (t) {
        const row = document.createElement('div');
        row.className = 'admin-list-item';
        const label = document.createElement('span');
        label.className = 'admin-meta';
        label.textContent = t.styleLabel + (t.typeLabel ? ' · ' + t.typeLabel : '') + (t.sizeLabel ? ' · ' + t.sizeLabel : '');
        const del = document.createElement('button');
        del.type = 'button';
        del.className = 'admin-btn-delete';
        del.textContent = 'Remove';
        del.addEventListener('click', async function () {
            const msg = document.getElementById('bmTplMsg');
            del.disabled = true;
            try {
                const res = await fetch(BACKEND_URL + '/admin/box-template/' + encodeURIComponent(t.id), {
                    method: 'DELETE', headers: adminAuthHeaders(),
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'Delete failed.');
                bmTemplates = data.templates || [];
                bmRefreshStyleOptions();
                bmRenderTemplateList();
                showAdminMsg(msg, 'Deleted.', false);
            } catch (err) {
                showAdminMsg(msg, err.message, true);
                del.disabled = false;
            }
        });
        row.appendChild(label);
        row.appendChild(del);
        wrap.appendChild(row);
    });
}

document.getElementById('bmTplUpload').addEventListener('click', async function () {
    const msg = document.getElementById('bmTplMsg');
    const files = [...document.getElementById('bmTplFile').files];
    if (!files.length) { showAdminMsg(msg, 'Choose at least one die-line image first.', true); return; }

    // The manual overrides only make sense for a single file — with several
    // selected, every caption is read from its own artwork.
    const overrides = {};
    if (files.length === 1) {
        ['Style', 'Type', 'Size'].forEach(function (k) {
            const v = document.getElementById('bmTpl' + k).value.trim();
            if (v) overrides[k.toLowerCase() + 'Label'] = v;
        });
    }

    this.disabled = true;
    const label = this.textContent;
    const done = [];
    const failed = [];

    try {
        for (let i = 0; i < files.length; i++) {
            this.textContent = files.length > 1 ? ('Uploading ' + (i + 1) + ' of ' + files.length + '…') : 'Uploading…';
            showAdminMsg(msg, 'Reading the caption off ' + files[i].name + '…', false);

            const form = new FormData();
            form.append('template', files[i]);
            Object.keys(overrides).forEach(function (k) { form.append(k, overrides[k]); });

            try {
                const res = await fetch(BACKEND_URL + '/admin/box-template', {
                    method: 'POST', headers: adminAuthHeaders(), body: form,
                });
                const data = await res.json();
                if (!res.ok) throw new Error(data.error || 'upload failed');
                bmTemplates = data.templates || [];
                const t = data.template;
                done.push(t.styleLabel + (t.typeLabel ? ' · ' + t.typeLabel : '') + (t.sizeLabel ? ' · ' + t.sizeLabel : ''));
            } catch (err) {
                // One bad file must not abandon the rest of the batch.
                failed.push(files[i].name + ' (' + err.message + ')');
            }
            bmRefreshStyleOptions();
            bmRenderTemplateList();
        }

        if (done.length && !failed.length) {
            showAdminMsg(msg, 'Saved ' + done.length + ': ' + done.join(', '), false);
            document.getElementById('bmTplFile').value = '';
            ['Style', 'Type', 'Size'].forEach(function (k) { document.getElementById('bmTpl' + k).value = ''; });
        } else if (done.length) {
            showAdminMsg(msg, 'Saved ' + done.length + ', but these failed: ' + failed.join('; '), true);
        } else {
            showAdminMsg(msg, 'Nothing saved: ' + failed.join('; '), true);
        }
    } finally {
        this.disabled = false;
        this.textContent = label;
    }
});

bmPopulateColours();

// ── 3D preview ───────────────────────────────────────────────────────────────
//
// A folded view of the same box the flat die-line describes: its real length,
// width and height, its colour, and the logo on the lid at the size that was
// asked for. Built with three.js because a lit, perspective solid reads as a box
// in a way a CSS-transformed cube does not, and it can be turned to check the
// logo from another angle.

let bm3d = null;   // { renderer, scene, camera, mesh, frame, observer }

// Paints one face. The lid also carries the logo, sized as a fraction of the
// face rather than in pixels, so it stays true to the inches that were entered
// whatever texture resolution is used.
function bm3dFaceTexture(hex, faceW, faceH, logoImage, logoFrac) {
    const LONG = 1024;
    const ratio = faceH / faceW;
    const c = document.createElement('canvas');
    c.width = LONG;
    c.height = Math.max(8, Math.round(LONG * ratio));
    const ctx = c.getContext('2d');
    ctx.fillStyle = hex;
    ctx.fillRect(0, 0, c.width, c.height);
    // On a metallic card the face is the card, not a colour. Drawn to cover so
    // the grain is not stretched out of shape on a long face, and painted over
    // the flat fill so a failed load still leaves a sensible box rather than a
    // transparent one.
    if (bmBoxTexture) {
        const scale = Math.max(c.width / bmBoxTexture.naturalWidth, c.height / bmBoxTexture.naturalHeight);
        const dw = bmBoxTexture.naturalWidth * scale;
        const dh = bmBoxTexture.naturalHeight * scale;
        ctx.drawImage(bmBoxTexture, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
    }

    if (logoImage && logoFrac) {
        const lw = c.width * logoFrac.w;
        const lh = c.height * logoFrac.h;
        // x/y are offsets from the centre of the face, as a fraction of it, so
        // moving the logo on the flat mockup moves it on the face by the same
        // amount.
        const cx = c.width * (0.5 + (logoFrac.x || 0));
        const cy = c.height * (0.5 + (logoFrac.y || 0));
        // Turned about its own centre, matching the flat mockup. This canvas is
        // built to the face's aspect ratio, so its pixels are square against the
        // face and an angle here is the same angle on the box — no correction
        // needed for the face being oblong.
        const angle = ((logoFrac.angle || 0) * Math.PI) / 180;
        ctx.save();
        ctx.translate(cx, cy);
        if (angle) ctx.rotate(angle);
        ctx.drawImage(logoImage, -lw / 2, -lh / 2, lw, lh);
        ctx.restore();
    }

    const tex = new THREE.Texture(c);
    tex.needsUpdate = true;
    tex.anisotropy = 4;
    return tex;
}

function bm3dDispose() {
    if (!bm3d) return;
    cancelAnimationFrame(bm3d.frame);
    if (bm3d.observer) bm3d.observer.disconnect();
    (bm3d.meshes || []).forEach(function (m) {
        m.geometry.dispose();
        (Array.isArray(m.material) ? m.material : [m.material]).forEach(function (mat) {
            if (mat.map) mat.map.dispose();
            mat.dispose();
        });
    });
    bm3d.renderer.dispose();
    if (bm3d.renderer.domElement.parentNode) {
        bm3d.renderer.domElement.parentNode.removeChild(bm3d.renderer.domElement);
    }
    bm3d = null;
}

// A TOP-BOTTOM box is two pieces, not one solid: a base, and a lid that slides
// over it. The lid is cut slightly larger in both horizontal directions so it
// clears the base walls — the standard allowance is a quarter inch — which is
// why a real one has a visible lip and a seam partway down the side. Modelling
// it as a single block hid exactly the detail the customer is looking at.
const BM_LID_ALLOWANCE = 0.25;   // inches added to length and width
// The lid runs the full assembled height: it telescopes right down over the
// base and covers it completely, so a closed box shows no seam, no step and no
// strip of base along the bottom. Anything less left a visible joint partway
// down the side, which is not what these boxes look like shut.
const BM_LID_HEIGHT_FRACTION = 1;
// The base is a touch shorter so it sits inside the lid rather than holding it
// off the ground and reopening the gap the full-height lid exists to remove.
const BM_BASE_HEIGHT_FRACTION = 0.94;

// How far the magnet flap reaches down the front wall. Short of the full wall,
// because the flap has to clear the base's front edge as it swings shut.
const BM_FLAP_DEPTH_FRACTION = 0.82;

// How much smaller the tray is than the sleeve it runs in. It has to be a close
// fit: at exactly the sleeve's size the two surfaces are coplanar and the depth
// buffer picks between them at random, which reads as flicker down the sides,
// but any more slack than this and the sleeve's own floor shows through the gap
// as a bright rim around the base of the shut box.
const BM_TRAY_CLEARANCE = 0.985;
// Board has a thickness and a crease; nothing folded from paper has a
// mathematically sharp corner. Rounding by a small fraction of the shortest edge
// is most of what separates a rendered box from a rendered cube.
const BM_CORNER_ROUND = 0.045;

// A box with softened edges.
//
// three's RoundedBoxGeometry lives in examples/, which the UMD build on the CDN
// does not carry, so this rounds a segmented BoxGeometry directly: each vertex is
// pushed out from the nearest point on an inset box, which leaves flat faces flat
// and curves only the edges and corners. Face UVs are untouched, so the logo
// still lands where it should.
function bmRoundedBox(w, h, d, radius) {
    const r = Math.min(radius, w / 2, h / 2, d / 2);
    const geo = new THREE.BoxGeometry(w, h, d, 5, 5, 5);
    const pos = geo.attributes.position;
    const ix = w / 2 - r, iy = h / 2 - r, iz = d / 2 - r;
    const v = new THREE.Vector3();
    const inner = new THREE.Vector3();
    for (let i = 0; i < pos.count; i++) {
        v.fromBufferAttribute(pos, i);
        inner.set(
            Math.max(-ix, Math.min(ix, v.x)),
            Math.max(-iy, Math.min(iy, v.y)),
            Math.max(-iz, Math.min(iz, v.z))
        );
        v.sub(inner);
        if (v.lengthSq() > 1e-10) v.setLength(r);
        v.add(inner);
        pos.setXYZ(i, v.x, v.y, v.z);
    }
    geo.computeVertexNormals();
    return geo;
}

// A soft contact shadow so the box sits on something instead of floating.
function bmShadowPlane(spanX, spanZ) {
    const c = document.createElement('canvas');
    c.width = c.height = 256;
    const ctx = c.getContext('2d');
    const g = ctx.createRadialGradient(128, 128, 8, 128, 128, 126);
    g.addColorStop(0, 'rgba(15,23,42,0.46)');
    g.addColorStop(0.5, 'rgba(15,23,42,0.18)');
    g.addColorStop(1, 'rgba(15,23,42,0)');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, 256, 256);
    const tex = new THREE.Texture(c);
    tex.needsUpdate = true;
    const mesh = new THREE.Mesh(
        new THREE.PlaneGeometry(spanX, spanZ),
        new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false })
    );
    mesh.rotation.x = -Math.PI / 2;
    return mesh;
}

function bmIsTopBottom(styleLabel) {
    const t = String(styleLabel || '').toUpperCase();
    // A gala box shuts the same way — a separate lid dropped over a base — and
    // its die-line is the same cross-shaped tray, so it folds by the same rules.
    // What makes it three-part is the platform that sits inside, which is not on
    // this drawing and does not change how the box closes.
    return (t.indexOf('TOP') !== -1 && t.indexOf('BOTTOM') !== -1) || t.indexOf('GALA') !== -1;
}

// A flap magnetic box is one piece, not two: the lid is creased onto the top of
// the back wall and swings over, and a flap on its front edge folds down against
// the front wall, where the magnet holds it shut.
function bmIsFlapMagnetic(styleLabel) {
    return /MAGNET/i.test(String(styleLabel || ''));
}

// A sliding box is a matchbox: an open-ended sleeve with a tray that slides out
// of one end. The supplied die-line is the sleeve — four panels in a row that
// wrap into a tube — so the drawing measures the tube, and the tray is the piece
// that moves. Covers the handle variant too, which is the same sleeve with a
// pull tab.
function bmIsSliding(styleLabel) {
    return /SLIDING/i.test(String(styleLabel || ''));
}

// Works out which panel of the die-line is which face of the folded box.
//
// The largest panel is the one the lid is printed on. The others are read off
// its edges: a panel sitting to its left, overlapping it vertically, folds up as
// the left wall, and so on. That is the whole reason this exists — a logo
// dragged onto a side wing has to appear on that wall in 3D, not be clamped back
// onto the lid because the lid is the only face we bothered to map.
// Which panel of a flap magnetic die the print actually goes on.
//
// Its lid and base are the same size — they are the two faces of one box — so
// choosing "the largest" decides between them on a rounding error, and on the
// Earring die it chose the base, putting the logo on the underside. What tells
// them apart is the magnet flap: the lid is the panel it hangs off, and beyond
// that flap the drawing is cut on the diagonal, leaving no straight edge for it
// to end on. Measured across all eleven supplied dies, the lid's outer edge
// therefore sits 51 to 69 pixels from the end of the drawing, while the base's
// is 180 to 230 away, behind the box's own front wall.
function bmPickFlapLid(panelBoxes, region) {
    if (!panelBoxes || panelBoxes.length < 2 || !region) return null;
    const regionH = region.bottom - region.top;
    if (!(regionH > 0)) return null;

    // A panel taller than the whole drawing is two panels the fill ran
    // together, which is no basis for choosing anything.
    const sane = panelBoxes.filter(function (b) {
        return b.height <= regionH && b.minY >= region.top - 1 && b.maxY <= region.bottom + 1;
    });
    if (sane.length < 2) return null;

    const sorted = [...sane].sort(function (a, b) { return b.area - a.area; });
    const pair = sorted.filter(function (b) { return b.area >= sorted[0].area * 0.85; });
    if (pair.length < 2) return null;   // no matching pair, so nothing to choose between

    const outerGap = (b) => Math.min(b.minY - region.top, region.bottom - b.maxY);
    return pair.reduce(function (best, b) { return outerGap(b) < outerGap(best) ? b : best; });
}

// `mainPanel` names the panel the print goes on, for the dies where that is not
// simply the biggest one. Everything else is read off its edges as before.
function bmClassifyFaces(panelBoxes, mainPanel) {
    if (!panelBoxes || !panelBoxes.length) return null;
    const sorted = [...panelBoxes].sort(function (a, b) { return b.area - a.area; });
    const main = mainPanel || sorted[0];
    const faces = { top: main, left: null, right: null, front: null, back: null };

    const overlaps = (a1, a2, b1, b2) => Math.min(a2, b2) - Math.max(a1, b1) > 0;

    sorted.filter(function (b) { return b !== main; }).forEach(function (b) {
        const dx = b.cx - main.cx;
        const dy = b.cy - main.cy;
        if (Math.abs(dx) > Math.abs(dy)) {
            // Must share rows with the lid, or a corner ear would be mistaken
            // for a wall.
            if (!overlaps(b.minY, b.maxY, main.minY, main.maxY)) return;
            const key = dx < 0 ? 'left' : 'right';
            if (!faces[key] || Math.abs(b.cx - main.cx) < Math.abs(faces[key].cx - main.cx)) faces[key] = b;
        } else {
            if (!overlaps(b.minX, b.maxX, main.minX, main.maxX)) return;
            const key = dy < 0 ? 'back' : 'front';
            if (!faces[key] || Math.abs(b.cy - main.cy) < Math.abs(faces[key].cy - main.cy)) faces[key] = b;
        }
    });
    return faces;
}

// The box's shape, taken from the die-line rather than from the name on the
// folder. The drawing is the artwork that actually gets printed, so it is the
// honest record: seven of the nine supplied sizes agree with their name to
// within 1%, but the long necklace dies ("11x2", "9x2") are drawn at about 4:1
// where their name says 5.5:1. Building the 3D box from the name stretched the
// lid to an aspect the die-line never had, and since the logo is positioned as a
// fraction of the panel it carries that stretch with it — which is why a logo
// centred on the flat die came out the wrong shape and off-centre on the box.
//
// The name still fixes the absolute scale: its larger footprint number is
// matched to the panel's longer edge, so an "11x2" box is still eleven inches
// long. Only the proportions come from the drawing.
// `trustDrawingOverName` says whether this die's main panel is a faithful record
// of the box's footprint. On a top-bottom tray it is — the centre panel IS the
// lid, and seven of the nine supplied sizes match their name to within 1.5%. On
// a flap magnetic or sliding die it is not: the panel is one of several in a
// strip and is cut short where the next crease falls, so the Ring Box's lid
// panel measures 1.13:1 on a box that really is square. Checking the name
// against a panel like that would reject a name that is perfectly correct.
function bmDieGeometry(tpl, faces, trustDrawingOverName) {
    const namedL = (tpl && tpl.length) || 0;
    const namedW = (tpl && tpl.width) || 0;
    const namedH = (tpl && tpl.height) || 0;
    const plain = { length: namedL, width: namedW, height: namedH, pxPerIn: null, fromDie: false, depthFromDie: false };

    const top = faces && faces.top;
    if (!top || !(top.width > 0) || !(top.height > 0)) return plain;
    const anchorIn = Math.max(namedL, namedW);
    if (!(anchorIn > 0)) return plain;

    const pxPerIn = Math.max(top.width, top.height) / anchorIn;
    const round = function (v) { return Math.round(v * 100) / 100; };

    // A name that spells out all three dimensions is usually better evidence
    // than the drawing: a die's panels are cut a little over size for the board
    // to wrap, so measuring them puts the footprint out by a percent or two.
    //
    // Usually, but not always — so it is checked rather than assumed. The logo
    // is positioned as a fraction of the die's panel, so if the box is built to
    // a footprint that panel does not have, the logo is stretched by whatever
    // the difference is. Measured across the supplied dies, seven of the nine
    // top-bottom sizes match their name to within 1.5%, while "11x2" is drawn at
    // 4.09:1 against the 5.5:1 its name claims and "9x2" at 4.03:1 against 4.5:1.
    // Those two keep the drawing's own footprint; the rest take the name's.
    //
    // The DEPTH comes from the name either way. A top-bottom die cannot show it:
    // its walls are cut shorter than the assembled box is deep, so every one of
    // these measured around 0.98in whether the box was 1in deep or 1.5in.
    const namedAspect = (namedL > 0 && namedW > 0)
        ? Math.max(namedL, namedW) / Math.min(namedL, namedW) : 0;
    const dieAspect = Math.max(top.width, top.height) / Math.min(top.width, top.height);
    const nameFitsDrawing = !trustDrawingOverName
        || (namedAspect > 0 && Math.abs(namedAspect - dieAspect) / dieAspect <= 0.08);

    if (namedL > 0 && namedW > 0 && namedH > 0 && nameFitsDrawing) {
        const longSide = Math.max(namedL, namedW);
        const shortSide = Math.min(namedL, namedW);
        const wide = top.width >= top.height;
        return {
            length: wide ? longSide : shortSide,
            width: wide ? shortSide : longSide,
            height: namedH,
            pxPerIn: Math.max(top.width, top.height) / longSide,
            fromDie: true,
            depthFromDie: false,
        };
    }

    // A wall laid flat is the box's depth. Where a wall butts onto its own tuck
    // flap with no gap between them the two read as a single region, which
    // measures far too deep — on the 11x2 die that is 521px against the 304px
    // the other pair of walls reports. So take the shallowest wall, never the
    // deepest: a merged flap can only ever make a wall look bigger.
    let wallPx = 0;
    [
        faces.front && faces.front.height, faces.back && faces.back.height,
        faces.left && faces.left.width, faces.right && faces.right.width,
    ].forEach(function (v) {
        if (v > 0 && (!wallPx || v < wallPx)) wallPx = v;
    });

    return {
        length: round(top.width / pxPerIn),
        width: round(top.height / pxPerIn),
        height: namedH || (wallPx ? round(wallPx / pxPerIn) : 0),
        pxPerIn: pxPerIn,
        fromDie: true,
        // Only worth saying when the drawing is where the depth came from.
        depthFromDie: !namedH && wallPx > 0,
        // Worth saying when the box is not the shape its name claims.
        shapeFromDie: namedAspect > 0 && !nameFitsDrawing,
    };
}

// Which face the logo is on, and where within it.
//
// Position and size are expressed against the panel's own box rather than
// converted through inches, because that panel IS the face — mapping one
// rectangle onto the other keeps the logo exactly where it was put, at the size
// it was drawn.
function bm3dLogoPlacement() {
    const c = bm3dContext;
    const fallback = { face: 'top', w: 0.5, h: 0.25, x: 0, y: 0 };
    if (!c || !c.faces || !bmLogoObject) return fallback;

    const cx = bmLogoObject.left / c.scale;
    const cy = bmLogoObject.top / c.scale;
    const lw = (bmLogoObject.width * bmLogoObject.scaleX) / c.scale;
    const lh = (bmLogoObject.height * bmLogoObject.scaleY) / c.scale;

    const entries = Object.keys(c.faces)
        .filter(function (k) { return c.faces[k]; })
        .map(function (k) { return { key: k, box: c.faces[k] }; });
    if (!entries.length) return fallback;

    // Prefer the panel the logo actually sits inside; otherwise the nearest, so
    // a logo over a fold line or an ear still lands somewhere sensible.
    let chosen = entries.find(function (e) {
        return cx >= e.box.minX && cx <= e.box.maxX && cy >= e.box.minY && cy <= e.box.maxY;
    });
    if (!chosen) {
        let best = Infinity;
        entries.forEach(function (e) {
            const d = Math.pow(cx - e.box.cx, 2) + Math.pow(cy - e.box.cy, 2);
            if (d < best) { best = d; chosen = e; }
        });
    }

    const b = chosen.box;
    return {
        face: chosen.key,
        // Unrotated dimensions: the turn is applied when the face is painted, so
        // measuring the turned bounding box here would swell the logo as it spun.
        w: Math.min(0.98, lw / b.width),
        h: Math.min(0.98, lh / b.height),
        x: Math.max(-0.5, Math.min(0.5, (cx - b.cx) / b.width)),
        y: Math.max(-0.5, Math.min(0.5, (cy - b.cy) / b.height)),
        angle: bmLogoObject.angle || 0,
    };
}

// A flat panel lying in the XZ plane, printed side up. Every piece of the box is
// one of these; folding is done by the group each one hangs from.
function bmPanel(sizeX, sizeZ, material) {
    const g = new THREE.PlaneGeometry(sizeX, sizeZ);
    g.rotateX(-Math.PI / 2);
    return new THREE.Mesh(g, material);
}

// Builds one tray — a base or a lid — as a centre panel with four walls on
// hinges, plus the corner ears that hold a real tray together.
//
// The walls are not part of the centre panel's geometry: each hangs from a group
// positioned exactly on its fold line, so folding is a rotation of that group
// rather than a morph between two shapes. That is what makes the open state a
// true die-line — the flat layout is the same panels, just unfolded.
// `dirSign` is +1 for a base, whose walls fold up, and -1 for a lid, whose walls
// fold down. A lid is not a flipped base: its printed face is the outside, so it
// lies print-up on the sheet and stays print-up on the box — the walls simply
// crease the other way. Turning the whole lid over instead put the camera behind
// its centre panel, and a double-sided plane seen from behind shows its texture
// mirrored, which is why the logo read backwards.
// `floor` optionally widens just the centre panel beyond the walls. The base
// needs that: its walls are cut narrower so the lid can slide over them, which
// leaves a ring of daylight between the two at the bottom rim — real board
// closes that with its own thickness, but a zero-thickness plane cannot, so you
// could see straight into the box whenever it was tilted. Widening the floor to
// the lid's own footprint seals the underside without moving any wall.
function bmBuildTray(L, W, H, hex, logoImage, logoFrac, dirSign, floor) {
    const dir = dirSign === -1 ? -1 : 1;
    const floorL = (floor && floor.L) || L;
    const floorW = (floor && floor.W) || W;
    const group = new THREE.Group();
    const mat = (fw, fh, img, frac) => new THREE.MeshLambertMaterial({
        map: bm3dFaceTexture(hex, fw, fh, img, frac),
        side: THREE.DoubleSide,
    });

    // Every face keeps a handle on its material and its real size, so the logo
    // can be repainted onto whichever one it has been dragged to.
    const faceInfo = {};
    const onFace = (key) => (logoFrac && logoFrac.face === key ? logoFrac : null);

    const centreMaterial = mat(floorL, floorW, logoImage, onFace('top'));
    faceInfo.top = { material: centreMaterial, w: floorL, h: floorW };
    group.add(bmPanel(floorL, floorW, centreMaterial));

    const hinges = [];
    const ears = [];

    // +X and -X walls fold about the Z axis; +Z and -Z about the X axis.
    const makeWall = (key, pos, panelOffset, size, axis, sign) => {
        const hinge = new THREE.Group();
        hinge.position.set(pos[0], 0, pos[2]);
        const material = mat(size[0], size[1], logoImage, onFace(key));
        faceInfo[key] = { material, w: size[0], h: size[1] };
        const panel = bmPanel(size[0], size[1], material);
        panel.position.set(panelOffset[0], 0, panelOffset[2]);
        hinge.add(panel);
        group.add(hinge);
        hinges.push({ hinge, axis, sign });
        return hinge;
    };

    const right = makeWall('right', [L / 2, 0, 0], [H / 2, 0, 0], [H, W], 'z', 1);
    const left = makeWall('left', [-L / 2, 0, 0], [-H / 2, 0, 0], [H, W], 'z', -1);
    const front = makeWall('front', [0, 0, W / 2], [0, 0, H / 2], [L, H], 'x', -1);
    const back = makeWall('back', [0, 0, -W / 2], [0, 0, -H / 2], [L, H], 'x', 1);
    const walls = { right, left, front, back };

    // Corner ears: hinged on the ends of the side walls, folding inward to sit
    // against the end walls. They are children of the wall hinge, so they inherit
    // the wall's fold and only add their own on top.
    const earDepth = Math.min(H * 0.92, W * 0.30);
    [[right, 1], [left, -1]].forEach(function (pair) {
        const wall = pair[0];
        [1, -1].forEach(function (zSign) {
            const earHinge = new THREE.Group();
            // Hinged a hair inside the end wall's fold line. Exactly on it the
            // folded ear ends up coplanar with that wall and the two z-fight,
            // which showed as a nick in the corner of the closed box.
            earHinge.position.set(pair[1] * H / 2, 0, zSign * (W / 2 - W * 0.012));
            // Slightly shorter than the wall it hangs from. At exactly the wall
            // height the ear's own edge showed past the fold as a tab sticking
            // out of the closed box.
            const ear = bmPanel(H * 0.94, earDepth, mat(H, earDepth));
            ear.position.set(0, 0, zSign * earDepth / 2);
            earHinge.add(ear);
            wall.add(earHinge);
            ears.push({ hinge: earHinge, zSign });
        });
    });

    function setFold(t) {
        const a = (Math.PI / 2) * t * dir;
        hinges.forEach(function (h) {
            h.hinge.rotation.set(0, 0, 0);
            if (h.axis === 'z') h.hinge.rotation.z = h.sign * a;
            else h.hinge.rotation.x = h.sign * a;
        });
        // Ears tuck in slightly behind the walls, so they trail the main fold.
        const et = Math.max(0, (t - 0.35) / 0.65);
        ears.forEach(function (e) {
            e.hinge.rotation.x = -e.zSign * (Math.PI / 2) * et * dir;
        });
    }

    setFold(0);
    return { group, setFold, centreMaterial, faceInfo, walls };
}

// A panel printed on the side that ends up outside, whichever way it is folded.
//
// The lid of a flap box turns through a full half-circle to close: the back wall
// stands up through ninety degrees and the lid comes over the top through
// ninety more. A single plane that reads correctly lying flat on the sheet is
// therefore face-down once the box is shut, and a double-sided plane seen from
// behind shows its texture mirrored — the same thing that once printed the logo
// backwards on the top-bottom lid. Two single-sided planes back to back, each
// carrying the artwork the right way round for the side it faces, are correct in
// both positions with nothing to reverse halfway.
function bmPrintedPanel(sizeX, sizeZ, texture) {
    const group = new THREE.Group();
    const materials = [];
    [0, Math.PI].forEach(function (turn) {
        const material = new THREE.MeshLambertMaterial({ map: texture, side: THREE.FrontSide });
        const mesh = bmPanel(sizeX, sizeZ, material);
        mesh.rotation.x = turn;
        // A hair apart, or the two coincide and the depth buffer picks between
        // them at random across the surface.
        mesh.position.y = turn ? -0.0002 : 0.0002;
        group.add(mesh);
        materials.push(material);
    });
    return { group: group, materials: materials };
}

// A flap magnetic box: one tray, with the lid creased onto the top of its back
// wall and a magnet flap creased onto the front edge of the lid.
//
// Everything hangs off the tray the way it does on the sheet, so unfolding is
// just the hinges running backwards and the flat state is the die-line. The
// three creases all turn the same way, which is what makes the lid arrive from
// directly above rather than swinging in from the side.
function bmBuildFlapBox(L, W, H, hex, logoImage, logoFrac) {
    const group = new THREE.Group();
    const onTop = logoFrac && logoFrac.face === 'top' ? logoFrac : null;

    // The tray carries the walls and the floor; its own centre panel is the
    // underside of the box, so it never takes the print.
    const body = bmBuildTray(L, W, H, hex, logoImage, onTop ? null : logoFrac, 1);
    body.group.position.y = -H / 2;
    group.add(body.group);

    const back = body.walls && body.walls.back;
    if (!back) return { group: group, setFold: body.setFold, faceInfo: body.faceInfo };

    // Creased onto the far edge of the back wall, exactly as on the sheet.
    const lidHinge = new THREE.Group();
    lidHinge.position.set(0, 0, -H);
    back.add(lidHinge);

    const lidTexture = bm3dFaceTexture(hex, L, W, logoImage, onTop);
    const lid = bmPrintedPanel(L, W, lidTexture);
    lid.group.position.set(0, 0, -W / 2);
    lidHinge.add(lid.group);

    // The magnet flap, creased onto the lid's front edge.
    const flapDepth = H * BM_FLAP_DEPTH_FRACTION;
    const flapHinge = new THREE.Group();
    // Measured from the lid's centre, which is where its group sits — not from
    // the crease it hangs off, or the flap floats half a lid clear of the panel
    // it is joined to.
    flapHinge.position.set(0, 0, -W / 2);
    lid.group.add(flapHinge);
    const flapMat = new THREE.MeshLambertMaterial({
        map: bm3dFaceTexture(hex, L, flapDepth), side: THREE.DoubleSide,
    });
    const flap = bmPanel(L, flapDepth, flapMat);
    flap.position.set(0, 0, -flapDepth / 2);
    flapHinge.add(flap);

    const faceInfo = {};
    Object.keys(body.faceInfo).forEach(function (k) {
        if (k !== 'top') faceInfo[k] = body.faceInfo[k];
    });
    faceInfo.top = { material: lid.materials[0], materials: lid.materials, w: L, h: W };
    faceInfo.top.hasLogo = Boolean(onTop);

    const ease = (v) => (v < 0.5 ? 2 * v * v : 1 - Math.pow(-2 * v + 2, 2) / 2);
    const part = (t, from, to) => Math.max(0, Math.min(1, (t - from) / (to - from)));

    function setFold(t) {
        // Walls first, then the lid comes over, and the magnet flap catches last
        // — which is the order your hands do it in, and it keeps the flap from
        // sweeping through the front wall on the way.
        body.setFold(part(t, 0, 0.55));
        lidHinge.rotation.x = (Math.PI / 2) * ease(part(t, 0.45, 0.94));
        flapHinge.rotation.x = (Math.PI / 2) * ease(part(t, 0.78, 1));
    }

    setFold(0);
    return { group: group, setFold: setFold, faceInfo: faceInfo, flapDepth: flapDepth };
}

// A sliding box: an open-ended sleeve with a tray that runs out of one end.
//
// The die-line supplied is the sleeve alone — four panels in a row that wrap
// into a tube, measured on the drawing as W, H, W, H around a length of L — so
// the sleeve is built as a chain of hinges the way the sheet is creased: each
// panel hangs off the far edge of the one before it, and every crease turns the
// same quarter turn. Flat, that chain is the die-line; folded, it is the tube.
//
// Every sleeve panel is printed on both faces (see bmPrintedPanel), because
// wrapping a tube puts its four panels at zero, a quarter, a half and three
// quarters of a turn: half of them would otherwise be facing away from the
// camera once the tube closes, showing their artwork mirrored.
function bmBuildSlidingBox(L, W, H, hex, logoImage, logoFrac) {
    const group = new THREE.Group();
    const faceInfo = {};
    const hinges = [];
    const onFace = (key) => (logoFrac && logoFrac.face === key ? logoFrac : null);

    // The chain: bottom, then up one side, across the top, and down the other.
    // Panel sizes alternate around the tube exactly as they alternate along the
    // sheet. The keys are the ones bmClassifyFaces hands out for a row of
    // panels, so a logo dragged one panel along the die-line lands one panel
    // around the tube.
    const wrap = [
        { key: 'front', depth: W },   // sleeve underside
        { key: 'left', depth: H },    // side wall
        { key: 'top', depth: W },     // the face the print goes on
        { key: 'right', depth: H },   // far side wall
    ];

    let parent = group;
    wrap.forEach(function (panel, i) {
        const hinge = new THREE.Group();
        if (i === 0) {
            // The first panel is the floor of the tube, laid at the bottom.
            hinge.position.set(0, -H / 2, -W / 2);
        } else {
            // Every later crease sits on the far edge of the panel before it.
            // Measured from that panel's centre, which is where its group sits —
            // a whole depth puts the crease half a panel out past the edge, and
            // the tube never closes.
            hinge.position.set(0, 0, wrap[i - 1].depth / 2);
            hinges.push(hinge);
        }
        const texture = bm3dFaceTexture(hex, L, panel.depth, logoImage, onFace(panel.key));
        const printed = bmPrintedPanel(L, panel.depth, texture);
        printed.group.position.set(0, 0, panel.depth / 2);
        hinge.add(printed.group);
        parent.add(hinge);
        faceInfo[panel.key] = {
            material: printed.materials[0],
            materials: printed.materials,
            w: L,
            h: panel.depth,
            hasLogo: Boolean(onFace(panel.key)),
        };
        parent = printed.group;
    });

    // The tray. It carries no print — the sleeve is what you see — but it still
    // takes the logo if one is dragged onto a panel that reads as its floor.
    // Nearly the full length of the sleeve, so that shut, the tray's end wall
    // stands in the mouth the way it does on a real one. Short of that you look
    // past it at a strip of bare sleeve floor.
    const trayL = L * 0.99;
    const trayW = W * BM_TRAY_CLEARANCE;
    // Short of the sleeve's inside height, so the tray's rim reads as a rim when
    // you look into the open end rather than closing it off.
    const trayH = H * BM_TRAY_CLEARANCE * 0.92;
    const tray = bmBuildTray(trayL, trayW, trayH, hex, null, null, 1);
    tray.group.position.y = -H / 2 + (H - trayH) * 0.04;
    group.add(tray.group);

    // Where the tray waits while the sleeve is still flat. It has to clear the
    // unfolded footprint of both pieces, not the shut box — a flat sleeve is
    // 2W + 2H across and a flat tray another W + 2H, so an offset sized to the
    // box left the two die-lines lying on top of each other.
    const openX = ((L + (trayL + 2 * trayH)) / 2) * 1.08;

    const ease = (v) => (v < 0.5 ? 2 * v * v : 1 - Math.pow(-2 * v + 2, 2) / 2);
    const part = (t, from, to) => Math.max(0, Math.min(1, (t - from) / (to - from)));

    function setFold(t) {
        const foldT = part(t, 0, 0.55);
        hinges.forEach(function (h) { h.rotation.x = -(Math.PI / 2) * foldT; });
        tray.setFold(foldT);
        // Only once the sleeve is a tube is there anything to slide into.
        tray.group.position.x = openX * (1 - ease(part(t, 0.55, 1)));
    }

    setFold(0);
    return { group: group, setFold: setFold, faceInfo: faceInfo, openX: openX, trayL: trayL, trayH: trayH };
}

function bmRender3D(dims, hex, logoImage, logoFrac, opts) {
    const stage = document.getElementById('bm3dStage');
    document.getElementById('bm3dPlaceholder').style.display = 'none';
    document.getElementById('bm3dFoldRow').style.display = 'flex';
    stage.style.display = 'block';

    bm3dDispose();

    const options = opts || {};
    const width = Math.max(200, stage.clientWidth);
    const height = Math.max(260, Math.round(width * 0.92));

    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(width, height);
    stage.appendChild(renderer.domElement);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(35, width / height, 0.1, 100);

    const L = dims.length || 2, W = dims.width || 2, H = dims.height || 1;
    const flapMagnetic = Boolean(options.flapMagnetic);
    const sliding = Boolean(options.sliding);
    const twoPiece = Boolean(options.separateLid) && !flapMagnetic && !sliding;
    const gap = twoPiece ? BM_LID_ALLOWANCE : 0;

    const longest = Math.max(L + gap, W + gap, H);
    const u = 1 / longest;

    const lidH = twoPiece ? H * BM_LID_HEIGHT_FRACTION : H;
    const baseH = twoPiece ? H * BM_BASE_HEIGHT_FRACTION : H;

    const pivot = new THREE.Group();
    // How much each 3D face has to shrink the die-line's fraction by, per face.
    // Empty for every style whose faces are the die panels at their own size.
    const faceFit = {};
    let base = null;
    let lid = null;
    let flapBox = null;
    let slidingBox = null;

    if (sliding) {
        // Sleeve plus tray, the tray running out of one end.
        slidingBox = bmBuildSlidingBox(L * u, W * u, H * u, hex, logoImage, logoFrac);
        pivot.add(slidingBox.group);
    } else if (flapMagnetic) {
        // One piece: tray, lid creased onto the back wall, magnet flap on the
        // lid's front edge.
        flapBox = bmBuildFlapBox(L * u, W * u, H * u, hex, logoImage, logoFrac);
        pivot.add(flapBox.group);
    } else {
        // Base tray. Its centre panel is the floor, so it sits at the bottom.
        base = bmBuildTray(L * u, W * u, baseH * u, hex, null, null, 1, {
            L: (L + gap) * u, W: (W + gap) * u,
        });
        base.group.position.y = -H * u / 2;
        pivot.add(base.group);

        // Lid tray. Same construction, but its walls crease downward, so it only
        // has to travel across and settle — no turning over.
        //
        // Its faces are the die panels plus the allowance, so the logo has to be
        // rescaled onto them or it comes out oversize by exactly that allowance.
        // Which of a face's two sides was widened depends on the face: the lid's
        // top gained it both ways, its end walls only across, its side walls only
        // along.
        if (gap > 0) {
            const gx = L / (L + gap);
            const gy = W / (W + gap);
            faceFit.top = { sx: gx, sy: gy };
            faceFit.left = { sx: 1, sy: gy };
            faceFit.right = { sx: 1, sy: gy };
            faceFit.front = { sx: gx, sy: 1 };
            faceFit.back = { sx: gx, sy: 1 };
        }
        lid = bmBuildTray(
            (L + gap) * u, (W + gap) * u, lidH * u, hex, logoImage,
            bmFitFracToFace(logoFrac, logoFrac && faceFit[logoFrac.face]), -1
        );
        pivot.add(lid.group);
    }

    scene.add(pivot);

    // Where the lid rests when the box is open: beside the base, flat, the way
    // two die-lines are laid out on a sheet.
    //
    // The gap has to clear the UNFOLDED footprint, not the box. A flat tray is
    // its floor plus a wall on each side — for a 2x2x1.5 that is five inches
    // across, not two — so an offset sized to the box left the two die-lines
    // lying on top of each other.
    const baseFlatX = (L + 2 * baseH) * u;
    const lidFlatX = ((L + gap) + 2 * lidH) * u;
    const baseFlatZ = (W + 2 * baseH) * u;
    const lidFlatZ = ((W + gap) + 2 * lidH) * u;
    const onePiece = flapMagnetic || sliding;
    const openOffsetX = onePiece ? 0 : ((baseFlatX + lidFlatX) / 2) * 1.06;
    const openOffsetZ = onePiece ? 0 : ((baseFlatZ + lidFlatZ) / 2) * 0.22;

    const shadow = bmShadowPlane((L + gap) * u * 2.2, (W + gap) * u * 2.2);
    shadow.position.y = -H * u / 2 - 0.004;
    scene.add(shadow);

    scene.add(new THREE.AmbientLight(0xffffff, 0.40));
    scene.add(new THREE.HemisphereLight(0xffffff, 0xc9d2e0, 0.34));
    const key = new THREE.DirectionalLight(0xfff8f0, 0.92);
    key.position.set(2.0, 3.6, 2.0);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xffffff, 0.20);
    fill.position.set(-2.4, 1.0, -1.8);
    scene.add(fill);

    // The camera pulls back as the box opens instead of being fixed at the
    // widest extent. Framed for the open state alone, the closed box — which is
    // what you look at most — sat small in the middle of the frame.
    const fovRad = (camera.fov * Math.PI) / 180;
    const distanceFor = (r) => (r / Math.sin(fovRad / 2)) * 1.06;

    const closedRadius = Math.sqrt(
        Math.pow((L + gap) * u, 2) + Math.pow(H * u, 2) + Math.pow((W + gap) * u, 2)
    ) / 2;
    // Unfolded, a flap box is one strip: front wall, floor, back wall, lid and
    // then the magnet flap, all in a line. It is much longer than it is wide, so
    // framing it as two trays side by side cropped the ends off.
    const flapFlatZ = flapMagnetic
        ? (2 * W + 2 * H + (flapBox ? flapBox.flapDepth / u : 0)) * u
        : 0;
    // Flat, a sliding box lies to ONE side of the origin rather than straddling
    // it: the sleeve creases away in +Z and the tray waits out in +X. Every
    // other style is symmetric about the middle, which is why the radius below
    // is half the span — so these two are doubled to cancel that halving, or the
    // open state hangs off the bottom of the view.
    const slideFlatX = slidingBox
        ? 2 * (slidingBox.openX + (slidingBox.trayL + 2 * slidingBox.trayH) / 2)
        : 0;
    const openSpanX = sliding
        ? slideFlatX
        : (flapMagnetic ? (L + 2 * H) * u : openOffsetX + (baseFlatX + lidFlatX) / 2);
    const openSpanZ = sliding
        ? 2 * (1.5 * W + 2 * H) * u
        : (flapMagnetic ? flapFlatZ : openOffsetZ + (baseFlatZ + lidFlatZ) / 2);
    // The lid now rises well above the base before dropping, so the vertical
    // extent has to count toward the framing or it leaves the top of the view.
    const openSpanY = onePiece ? H * u : (H * u / 2) + lidH * u * 2.0;
    const openRadius = Math.sqrt(openSpanX * openSpanX + openSpanY * openSpanY + openSpanZ * openSpanZ) / 2;

    const distClosed = distanceFor(closedRadius);
    const distOpen = distanceFor(openRadius);
    const dir = new THREE.Vector3(0.56, 0.68, 0.80).normalize();
    const placeCamera = (t) => {
        const d = distOpen + (distClosed - distOpen) * t;
        camera.position.copy(dir.clone().multiplyScalar(d));
        camera.lookAt(0, 0, 0);
    };
    placeCamera(1);

    pivot.rotation.x = 0;
    pivot.rotation.y = -0.42;

    // t: 0 flat on the sheet, 1 closed. The walls come up first and the lid only
    // starts travelling once they are mostly there, so the two never intersect.
    // A lid goes on from directly above, not in from the side. So the travel is
    // two distinct moves rather than one diagonal: the lid lifts and comes across
    // until it is squarely over the base, and only then drops straight down onto
    // it. Sliding it along one path looked like the lid was being posted in
    // sideways, which is not how the box shuts.
    const easeInOut = (v) => (v < 0.5 ? 2 * v * v : 1 - Math.pow(-2 * v + 2, 2) / 2);
    const hoverY = (H * u / 2) + lidH * u * 0.95;   // clear of the base walls
    const TRAVEL_PART = 0.6;                        // of the move, before the drop

    function setFold(t) {
        const foldT = Math.min(1, t / 0.62);
        const moveT = Math.max(0, Math.min(1, (t - 0.5) / 0.5));
        const travel = easeInOut(Math.min(1, moveT / TRAVEL_PART));
        const descend = easeInOut(Math.max(0, (moveT - TRAVEL_PART) / (1 - TRAVEL_PART)));

        if (sliding) {
            // The sleeve wraps, then the tray runs in. Both are its own.
            slidingBox.setFold(t);
        } else if (flapMagnetic) {
            // Every crease belongs to the one piece, so the whole fold is its own.
            flapBox.setFold(t);
        } else {
            base.setFold(foldT);
            lid.setFold(foldT);

            // Across first — finished before the drop begins.
            lid.group.position.x = openOffsetX * (1 - travel);
            lid.group.position.z = openOffsetZ * (1 - travel);
            // Then straight down, from the hover height to seated.
            lid.group.position.y = (1 - descend) * (hoverY * travel) + descend * (H * u / 2);
        }

        shadow.material.opacity = 0.25 + 0.75 * t;
        shadow.material.transparent = true;
        // The camera closes in as the box does. On a sliding box that is the
        // tray's journey, not the slider's: the sleeve is folded and the tray
        // still right out at the halfway mark, so following the slider pulled
        // the view in while there was still a tray's length outside it.
        placeCamera(sliding ? easeInOut(Math.max(0, Math.min(1, (t - 0.55) / 0.45))) : t);
    }

    let auto = true;
    let dragging = false;
    let lastX = 0, lastY = 0;
    const el = renderer.domElement;
    el.style.touchAction = 'none';
    el.style.cursor = 'grab';

    el.addEventListener('pointerdown', function (e) {
        dragging = true; auto = false;
        lastX = e.clientX; lastY = e.clientY;
        el.style.cursor = 'grabbing';
        el.setPointerCapture(e.pointerId);
    });
    el.addEventListener('pointermove', function (e) {
        if (!dragging) return;
        pivot.rotation.y += (e.clientX - lastX) * 0.008;
        pivot.rotation.x = Math.max(-1.2, Math.min(1.2, pivot.rotation.x + (e.clientY - lastY) * 0.008));
        lastX = e.clientX; lastY = e.clientY;
    });
    const stop = function () { dragging = false; el.style.cursor = 'grab'; };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);

    function loop() {
        if (auto) pivot.rotation.y += 0.004;
        renderer.render(scene, camera);
        bm3d.frame = requestAnimationFrame(loop);
    }

    let observer = null;
    if (window.ResizeObserver) {
        observer = new ResizeObserver(function () {
            const w = Math.max(200, stage.clientWidth);
            const h = Math.max(260, Math.round(w * 0.92));
            renderer.setSize(w, h);
            camera.aspect = w / h;
            camera.updateProjectionMatrix();
        });
        observer.observe(stage);
    }

    const meshes = [];
    scene.traverse(function (o) { if (o.isMesh) meshes.push(o); });

    // Faces belong to the lid: that is the piece the print goes on, and the base
    // is hidden once the box is shut.
    const faceInfo = sliding ? slidingBox.faceInfo : (flapMagnetic ? flapBox.faceInfo : lid.faceInfo);
    Object.keys(faceInfo).forEach(function (k) {
        faceInfo[k].hasLogo = Boolean(logoFrac && logoFrac.face === k);
    });

    bm3d = {
        renderer, scene, camera, pivot, meshes, frame: 0, observer,
        setFold,
        faceInfo,
        hex, logoImage, sliding, faceFit,
    };

    setFold(bm3dFoldValue());
    loop();
}

// Reads the open/close slider. Closed by default: that is the product, and the
// fold is something you go looking for.
function bm3dFoldValue() {
    const el = document.getElementById('bm3dFold');
    const v = el ? parseFloat(el.value) : 1;
    return Number.isFinite(v) ? v : 1;
}

document.getElementById('bm3dFold').addEventListener('input', function () {
    if (bm3d && bm3d.setFold) bm3d.setFold(bm3dFoldValue());
});

function bm3dSyncFromCanvas() {
    if (!bm3dContext || !bm3d || !bmLogoObject) return;
    const placement = bm3dLogoPlacement();
    bm3dUpdateLogo(placement);

    // Say which face it landed on, so moving across a fold line is confirmed in
    // words as well as in the picture.
    const meta = document.getElementById('bm3dMeta');
    const faceName = bmFaceName(placement.face, bm3d.sliding);
    if (meta && faceName) meta.textContent = meta.textContent.replace(/logo on [a-z ]+ at/, 'logo on ' + faceName + ' at');
}

// Repaints whichever face the logo is on, and clears the rest, so dragging it
// across a fold line on the flat mockup moves it onto the matching wall here.
// Only the affected materials are touched — rebuilding the scene per pointer
// move would throw away the angle the box had been turned to.
// A sliding box has no lid — the printed panel is the top of the sleeve.
function bmFaceName(face, sliding) {
    if (sliding) {
        return {
            top: 'the sleeve top', left: 'the left wall', right: 'the right wall',
            front: 'the sleeve underside', back: 'the sleeve top',
        }[face] || 'the sleeve top';
    }
    return {
        top: 'the lid', left: 'the left wall', right: 'the right wall',
        front: 'the front wall', back: 'the back wall',
    }[face] || 'the lid';
}

// A logo is placed as a fraction of the die-line panel, and that panel is the
// box's true face. A lid, though, is cut oversize so it can clear the base — a
// quarter inch on every side — so its faces are larger than the panels they are
// printed from. Painting the fraction straight onto one stretches the artwork by
// the whole allowance: on a 2in box a logo asked for at 1.00in came out at
// 1.125in, and the caption underneath claimed 1.00 while the picture showed
// otherwise. Rescaling the fraction through the two real sizes puts the logo
// back at the size that was typed in.
//
// Only a two-piece box has an allowance at all, so for every other style both
// factors are 1 and this returns the fraction untouched.
function bmFitFracToFace(frac, fit) {
    if (!frac || !fit) return frac;
    const sx = fit.sx || 1;
    const sy = fit.sy || 1;
    if (sx === 1 && sy === 1) return frac;
    return {
        face: frac.face,
        w: frac.w * sx,
        h: frac.h * sy,
        x: (frac.x || 0) * sx,
        y: (frac.y || 0) * sy,
        angle: frac.angle || 0,
    };
}

function bm3dUpdateLogo(placement) {
    if (!bm3d || !bm3d.faceInfo) return;
    // A die-line panel can classify as a face the folded box has no counterpart
    // for — a sliding sleeve is a tube of four panels, so a logo dropped on a
    // dust flap reads as 'back' and there is no back. Fall back to the printed
    // face rather than letting the logo vanish from the preview.
    const asked = (placement && placement.face) || 'top';
    const want = bm3d.faceInfo[asked] ? asked : 'top';
    Object.keys(bm3d.faceInfo).forEach(function (key) {
        const f = bm3d.faceInfo[key];
        if (!f) return;
        const carries = key === want;
        // Leave a face alone if it is already blank and should stay blank.
        if (!carries && !f.hasLogo) return;
        // A face may be printed on both of its sides — see bmPrintedPanel — and
        // then both have to be repainted or the logo moves on one side only.
        const mats = f.materials || [f.material];
        const old = mats[0].map;
        const fitted = carries
            ? bmFitFracToFace(placement, (bm3d.faceFit || {})[want])
            : null;
        const tex = bm3dFaceTexture(
            bm3d.hex, f.w, f.h, carries ? bm3d.logoImage : null, fitted
        );
        mats.forEach(function (m) { m.map = tex; m.needsUpdate = true; });
        f.hasLogo = carries;
        if (old && old !== tex) old.dispose();
    });
}
