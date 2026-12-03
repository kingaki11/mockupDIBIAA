// Report tab: how much the tool is being used — logos converted, mockups made,
// downloads, AI spend — over a chosen time range. Loaded after admin.js, whose
// adminAuthHeaders() it uses; the numbers come from GET /admin/usage.

const RP_SERIES = [
    { key: 'logos', label: 'Logos converted', color: 'var(--rp-s1)' },
    { key: 'mockups', label: 'Mockups made', color: 'var(--rp-s2)' },
];
const RP_SVG = 'http://www.w3.org/2000/svg';

let rpRange = '30d';
let rpData = null;
let rpRequest = 0;   // a slow answer for an old range must not overwrite a newer one

function rpEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text != null) el.textContent = text;
    return el;
}

function rpSvg(tag, attrs) {
    const el = document.createElementNS(RP_SVG, tag);
    Object.keys(attrs || {}).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
}

const rpNum = function (n) { return Number(n || 0).toLocaleString(); };
const rpMoney = function (n) { return '$' + Number(n || 0).toFixed(2); };

function rpBucketLabel(t, bucket, long) {
    const d = new Date(t);
    if (bucket === 'hour') return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
    if (bucket === 'month') return d.toLocaleDateString(undefined, { month: long ? 'long' : 'short', year: 'numeric' });
    if (bucket === 'week' && long) {
        return 'Week of ' + d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    }
    return d.toLocaleDateString(undefined, long
        ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }
        : { day: 'numeric', month: 'short' });
}

const RP_BUCKET_NAMES = { hour: 'Hour', day: 'Day', week: 'Week', month: 'Month' };

function rpWhen(t) {
    return new Date(t).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

// ── Load ──

async function rpLoad() {
    const msg = document.getElementById('rpMsg');
    const ticket = ++rpRequest;
    msg.textContent = 'Loading…';
    msg.className = 'admin-msg';
    try {
        const qs = '?range=' + encodeURIComponent(rpRange) + '&tz=' + new Date().getTimezoneOffset();
        const res = await fetch(BACKEND_URL + '/admin/usage' + qs, { headers: adminAuthHeaders() });
        const data = await res.json().catch(function () { return {}; });
        if (!res.ok) throw new Error(data.error || 'Could not load the report (' + res.status + ').');
        if (ticket !== rpRequest) return;
        rpData = data;
        msg.textContent = '';
        msg.className = 'admin-msg';
        rpRender(data);
    } catch (err) {
        if (ticket !== rpRequest) return;
        showAdminMsg(msg, err.message, true);
    }
}

document.querySelectorAll('.rp-range button').forEach(function (btn) {
    btn.addEventListener('click', function () {
        rpRange = this.dataset.range;
        document.querySelectorAll('.rp-range button').forEach(function (b) {
            const on = b === btn;
            b.classList.toggle('active', on);
            b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
        rpLoad();
    });
});

// ── Render ──

function rpRender(data) {
    const since = document.getElementById('rpSince');
    since.textContent = data.trackingSince
        ? 'Counting since ' + new Date(data.trackingSince).toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' })
            + '. Nothing from before then was recorded.'
        : 'Nothing recorded yet. Counting starts with the next sign-in, logo converted or mockup made.';

    rpRenderTiles(data.totals);
    rpRenderChart(data);
    rpRenderTable(data);
    rpRenderBars(document.getElementById('rpTopTemplates'), data.topTemplates, 'No mockups made in this period.');
    rpRenderBars(document.getElementById('rpTopColours'), data.topColours, 'No mockups made in this period.');
    rpRenderRecent(data.recent);
}

function rpRenderTiles(t) {
    const host = document.getElementById('rpTiles');
    host.textContent = '';
    const logoNotes = ['Convert Logo tab'];
    if (t.logosFailed) logoNotes.push(rpNum(t.logosFailed) + ' failed');
    if (t.aiFallbacks) logoNotes.push(rpNum(t.aiFallbacks) + ' traced without AI');
    const by = t.downloadsByWhat || {};
    const tiles = [
        { label: 'Logos converted', value: rpNum(t.logos), note: logoNotes.join(' · ') },
        { label: 'Mockups made', value: rpNum(t.mockups), note: 'Mockup tab' },
        {
            label: 'Downloads', value: rpNum(t.downloads),
            note: 'PNG ' + rpNum(by['mockup-png']) + ' · SVG ' + rpNum(by['mockup-svg']) + ' · logo SVG ' + rpNum(by['logo-svg']),
        },
        {
            label: 'AI cost (estimate)', value: rpMoney(t.aiCostUsd),
            note: rpNum(t.logos + t.logosFailed + t.mockupLogos) + ' AI redraws, both tabs',
        },
        { label: 'Sign-ins', value: rpNum(t.logins), note: 'Password logins' },
        { label: 'Browsers', value: rpNum(t.devices), note: 'Different browsers used' },
    ];
    tiles.forEach(function (tile) {
        const box = rpEl('div', 'rp-tile');
        box.appendChild(rpEl('div', 'rp-tile-label', tile.label));
        box.appendChild(rpEl('div', 'rp-tile-value', tile.value));
        box.appendChild(rpEl('div', 'rp-tile-note', tile.note));
        host.appendChild(box);
    });
}

// Clean integer ticks: steps of 1, 2, 5, 10, 20, 50… with at most four intervals.
function rpTicks(max) {
    let step = 1;
    const steps = [1, 2, 5];
    for (let p = 1, i = 0; Math.ceil(max / step) > 4; i++) {
        if (i === steps.length) { i = 0; p *= 10; }
        step = steps[i] * p;
    }
    const top = Math.max(step, Math.ceil(max / step) * step);
    const ticks = [];
    for (let v = 0; v <= top; v += step) ticks.push(v);
    return ticks;
}

// Grouped columns, one pair per day (or hour, week, month). The counts are
// small whole numbers, which a line would join with slopes that mean nothing.
function rpRenderChart(data) {
    const title = document.getElementById('rpChartTitle');
    title.textContent = { hour: 'Activity per hour, today', day: 'Activity per day', week: 'Activity per week', month: 'Activity per month' }[data.bucket] || 'Activity';

    const legend = document.getElementById('rpLegend');
    legend.textContent = '';
    RP_SERIES.forEach(function (s) {
        const item = rpEl('span', 'rp-legend-item');
        const key = rpEl('span', 'rp-key');
        key.style.background = s.color;
        item.appendChild(key);
        item.appendChild(document.createTextNode(s.label));
        legend.appendChild(item);
    });

    const host = document.getElementById('rpChart');
    host.textContent = '';
    const pts = data.series || [];
    const max = Math.max(0, ...pts.map(function (p) { return Math.max(p.logos, p.mockups); }));
    if (!pts.length || max === 0) {
        host.appendChild(rpEl('div', 'rp-empty', 'No logos converted or mockups made in this period.'));
        return;
    }

    const W = Math.max(280, host.clientWidth || 640);
    const H = 240;
    const m = { l: 36, r: 8, t: 12, b: 28 };
    const iw = W - m.l - m.r;
    const ih = H - m.t - m.b;
    const ticks = rpTicks(max);
    const top = ticks[ticks.length - 1];
    const y = function (v) { return m.t + ih - (v / top) * ih; };
    const band = iw / pts.length;
    const GAP = 2;   // surface gap between the two columns of a pair
    const barW = Math.max(1, Math.min(24, (band * 0.72 - GAP) / 2));
    const groupW = barW * 2 + GAP;
    const center = function (i) { return m.l + band * i + band / 2; };

    const svg = rpSvg('svg', {
        width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, class: 'rp-svg', tabindex: '0', role: 'img',
        'aria-label': title.textContent + ': ' + RP_SERIES.map(function (s) {
            return s.label + ' ' + pts.reduce(function (a, p) { return a + p[s.key]; }, 0);
        }).join(', ') + '. Use the left and right arrow keys to read each column, or open the table below.',
    });

    // Hover highlight sits behind everything else.
    const highlight = rpSvg('rect', { y: m.t, height: ih, width: band, class: 'rp-band', visibility: 'hidden' });
    svg.appendChild(highlight);

    // Recessive grid and y ticks.
    ticks.forEach(function (v) {
        svg.appendChild(rpSvg('line', { x1: m.l, x2: W - m.r, y1: y(v), y2: y(v), class: 'rp-grid' }));
        const lbl = rpSvg('text', { x: m.l - 8, y: y(v) + 4, 'text-anchor': 'end', class: 'rp-axis' });
        lbl.textContent = rpNum(v);
        svg.appendChild(lbl);
    });

    // About six x labels, always including both ends; the end ones align to
    // the plot edge so they are never cut off.
    const every = Math.max(1, Math.ceil(pts.length / 6));
    pts.forEach(function (p, i) {
        const last = i === pts.length - 1;
        if (i % every !== 0 && !last) return;
        if (!last && i !== 0 && pts.length - 1 - i < every / 2) return;   // would crowd the final label
        let xPos = center(i);
        let anchor = 'middle';
        if (pts.length > 1 && i === 0) { xPos = m.l; anchor = 'start'; }
        else if (pts.length > 1 && last) { xPos = W - m.r; anchor = 'end'; }
        const lbl = rpSvg('text', { x: xPos, y: H - 8, 'text-anchor': anchor, class: 'rp-axis' });
        lbl.textContent = rpBucketLabel(p.t, data.bucket, false);
        svg.appendChild(lbl);
    });

    // Columns: 4px rounded cap, square on the baseline; a zero draws nothing.
    const base = y(0);
    pts.forEach(function (p, i) {
        RP_SERIES.forEach(function (s, k) {
            const v = p[s.key];
            if (!v) return;
            const x0 = center(i) - groupW / 2 + k * (barW + GAP);
            const yTop = y(v);
            const r = Math.min(4, barW / 2, base - yTop);
            const d = 'M' + x0 + ' ' + base + 'V' + (yTop + r)
                + 'Q' + x0 + ' ' + yTop + ' ' + (x0 + r) + ' ' + yTop
                + 'H' + (x0 + barW - r)
                + 'Q' + (x0 + barW) + ' ' + yTop + ' ' + (x0 + barW) + ' ' + (yTop + r)
                + 'V' + base + 'Z';
            const bar = rpSvg('path', { d: d, class: 'rp-bar' });
            bar.style.fill = s.color;
            svg.appendChild(bar);
        });
    });

    // Hover: the whole band is the target, not just the (often thin) columns,
    // and one tooltip lists everything for that period.
    const hit = rpSvg('rect', { x: m.l, y: 0, width: iw, height: H, fill: 'transparent' });
    svg.appendChild(hit);
    host.appendChild(svg);

    const tip = rpEl('div', 'rp-tip');
    tip.style.display = 'none';
    host.appendChild(tip);

    let current = -1;
    function show(i) {
        current = i;
        const p = pts[i];
        highlight.setAttribute('x', m.l + band * i);
        highlight.setAttribute('visibility', 'visible');
        tip.textContent = '';
        tip.appendChild(rpEl('div', 'rp-tip-head', rpBucketLabel(p.t, data.bucket, true)));
        RP_SERIES.concat([{ key: 'downloads', label: 'Downloads', color: null }]).forEach(function (s) {
            const row = rpEl('div', 'rp-tip-row');
            const key = rpEl('span', 'rp-key');
            if (s.color) key.style.background = s.color; else key.style.visibility = 'hidden';
            row.appendChild(key);
            row.appendChild(rpEl('strong', null, rpNum(p[s.key])));
            row.appendChild(document.createTextNode(' ' + s.label));
            tip.appendChild(row);
        });
        tip.style.display = 'block';
        const tw = tip.offsetWidth;
        const right = center(i) + groupW / 2 + 10;
        const left = right + tw > W ? center(i) - groupW / 2 - 10 - tw : right;
        tip.style.left = Math.max(0, left) + 'px';
        tip.style.top = m.t + 'px';
    }
    function hide() {
        current = -1;
        highlight.setAttribute('visibility', 'hidden');
        tip.style.display = 'none';
    }
    function nearest(evt) {
        const box = svg.getBoundingClientRect();
        const px = (evt.clientX - box.left) * (W / box.width);
        return Math.max(0, Math.min(pts.length - 1, Math.floor((px - m.l) / band)));
    }
    hit.addEventListener('pointermove', function (e) { show(nearest(e)); });
    hit.addEventListener('pointerdown', function (e) { show(nearest(e)); });
    svg.addEventListener('pointerleave', hide);
    svg.addEventListener('focus', function () { show(pts.length - 1); });
    svg.addEventListener('blur', hide);
    svg.addEventListener('keydown', function (e) {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const from = current < 0 ? pts.length - 1 : current;
        show(Math.max(0, Math.min(pts.length - 1, from + (e.key === 'ArrowRight' ? 1 : -1))));
    });
}

function rpRenderTable(data) {
    const host = document.getElementById('rpTable');
    host.textContent = '';
    const table = rpEl('table', 'rp-table');
    const head = rpEl('tr');
    [RP_BUCKET_NAMES[data.bucket] || 'Period', 'Logos converted', 'Mockups made', 'Downloads']
        .forEach(function (h, i) { head.appendChild(rpEl('th', i ? 'rp-num' : null, h)); });
    const thead = rpEl('thead');
    thead.appendChild(head);
    table.appendChild(thead);
    const body = rpEl('tbody');
    (data.series || []).slice().reverse().forEach(function (p) {
        const tr = rpEl('tr');
        // A week needs no year here: the rows sit in order, and the column has
        // to leave room for three numbers on a phone.
        tr.appendChild(rpEl('td', null, data.bucket === 'week'
            ? 'Week of ' + new Date(p.t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
            : rpBucketLabel(p.t, data.bucket, true)));
        ['logos', 'mockups', 'downloads'].forEach(function (k) { tr.appendChild(rpEl('td', 'rp-num', rpNum(p[k]))); });
        body.appendChild(tr);
    });
    table.appendChild(body);
    host.appendChild(table);
}

// Most-used boxes and colours: one magnitude each, so one hue, sorted.
function rpRenderBars(host, rows, emptyText) {
    host.textContent = '';
    if (!rows || !rows.length) { host.appendChild(rpEl('div', 'rp-empty rp-empty-sm', emptyText)); return; }
    const max = rows[0].count;
    rows.forEach(function (r) {
        const row = rpEl('div', 'rp-bar-row');
        row.appendChild(rpEl('span', 'rp-bar-label', r.label));
        row.appendChild(rpEl('span', 'rp-bar-count', rpNum(r.count)));
        const track = rpEl('div', 'rp-bar-track');
        const fill = rpEl('div', 'rp-bar-fill');
        fill.style.width = Math.max(2, (r.count / max) * 100) + '%';
        track.appendChild(fill);
        row.appendChild(track);
        host.appendChild(row);
    });
}

function rpDescribe(e) {
    const d = e.detail || {};
    const box = [d.template, d.colour].filter(Boolean).join(' · ');
    if (e.kind === 'convert') {
        if (!e.ok) return { icon: '⚠️', text: d.source === 'mockup' ? 'Logo redraw for a mockup failed' : 'Logo conversion failed' };
        let text = d.source === 'mockup' ? 'Logo redrawn for a mockup' : 'Logo converted';
        if (d.ai === 'fallback') text += ' (traced without AI)';
        if (e.costUsd) text += ' · ~$' + e.costUsd.toFixed(3);
        return { icon: '🔄', text: text };
    }
    if (e.kind === 'mockup') return { icon: '🎁', text: 'Mockup made' + (box ? ' — ' + box : '') };
    if (e.kind === 'download') {
        const what = { 'mockup-png': 'Mockup PNG', 'mockup-svg': 'Mockup SVG', 'logo-svg': 'Logo SVG' }[d.what] || 'File';
        return { icon: '⬇️', text: what + ' downloaded' + (box ? ' — ' + box : '') };
    }
    if (e.kind === 'login') return { icon: '🔑', text: 'Signed in' };
    return { icon: '•', text: e.kind };
}

function rpRenderRecent(rows) {
    const host = document.getElementById('rpRecent');
    host.textContent = '';
    if (!rows || !rows.length) { host.appendChild(rpEl('div', 'rp-empty rp-empty-sm', 'Nothing in this period.')); return; }
    rows.forEach(function (e) {
        const info = rpDescribe(e);
        const row = rpEl('div', 'rp-recent-row');
        row.appendChild(rpEl('span', 'rp-recent-icon', info.icon));
        row.appendChild(rpEl('span', 'rp-recent-text', info.text));
        row.appendChild(rpEl('span', 'rp-recent-when', rpWhen(e.at)));
        host.appendChild(row);
    });
}

// The chart is drawn to its container's width, so redraw it when that changes.
let rpResizeTimer = null;
window.addEventListener('resize', function () {
    clearTimeout(rpResizeTimer);
    rpResizeTimer = setTimeout(function () {
        const panel = document.getElementById('tabPanel-report');
        if (rpData && panel && panel.style.display !== 'none') rpRenderChart(rpData);
    }, 150);
});
