// Turns the raw usage events into what the Report tab shows: headline counts,
// a per-day (or per-hour, -week, -month) series, the most-used boxes and a feed
// of recent activity.
//
// Days are the viewer's days, not the server's: the browser sends its UTC
// offset, so "today" in India starts at Indian midnight even on a UTC server.

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const RANGES = { today: 1, '7d': 7, '30d': 30, '90d': 90, all: null };
// Past about a month, one column per day gets too thin to read, so an all-time
// chart steps up to weeks, and past half a year to months.
const MAX_DAILY_BUCKETS = 31;
const MAX_WEEKLY_BUCKETS = 26;

function parseRange(value) {
    return Object.prototype.hasOwnProperty.call(RANGES, value) ? value : '30d';
}

// getTimezoneOffset() convention: minutes to ADD to local time to reach UTC
// (India is -330). Clamped to the real-world span of offsets.
function parseTzOffset(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? Math.max(-840, Math.min(840, n)) : 0;
}

function localStartOfDay(ms, tz) {
    const shift = tz * 60000;
    return Math.floor((ms - shift) / DAY) * DAY + shift;
}

// Weeks start on Monday.
function localStartOfWeek(ms, tz) {
    const day = localStartOfDay(ms, tz);
    const weekday = new Date(day - tz * 60000).getUTCDay();   // 0 = Sunday
    return day - ((weekday + 6) % 7) * DAY;
}

function localStartOfMonth(ms, tz) {
    const shift = tz * 60000;
    const d = new Date(ms - shift);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) + shift;
}

function nextMonth(ms, tz) {
    const shift = tz * 60000;
    const d = new Date(ms - shift);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) + shift;
}

// The window to count over, and how to slice it for the chart.
function resolveWindow(range, now, tz, firstEventAt) {
    const today = localStartOfDay(now, tz);
    const to = now + 1;
    if (range === 'today') return { range, from: today, to, chartFrom: today, bucket: 'hour', tz };
    if (range === '90d') {
        // Whole weeks, so the first column is not a partial one: 13 weeks ending
        // with this one, which is the 90 days give or take a few.
        const from = localStartOfWeek(today, tz) - 12 * WEEK;
        return { range, from, to, chartFrom: from, bucket: 'week', tz };
    }
    if (range !== 'all') {
        const from = today - (RANGES[range] - 1) * DAY;
        return { range, from, to, chartFrom: from, bucket: 'day', tz };
    }
    const first = firstEventAt == null ? today : localStartOfDay(Math.min(firstEventAt, now), tz);
    const days = (today - first) / DAY + 1;
    const bucket = days <= MAX_DAILY_BUCKETS ? 'day' : days <= MAX_WEEKLY_BUCKETS * 7 ? 'week' : 'month';
    const chartFrom = bucket === 'week' ? localStartOfWeek(first, tz)
        : bucket === 'month' ? localStartOfMonth(first, tz) : first;
    return { range, from: 0, to, chartFrom, bucket, tz };
}

function bucketStarts(win, now) {
    const out = [];
    if (win.bucket === 'month') {
        for (let t = win.chartFrom; t <= now; t = nextMonth(t, win.tz)) out.push(t);
    } else {
        const step = { hour: HOUR, day: DAY, week: WEEK }[win.bucket];
        for (let t = win.chartFrom; t <= now; t += step) out.push(t);
    }
    return out;
}

function bucketOf(ms, win) {
    if (win.bucket === 'month') return localStartOfMonth(ms, win.tz);
    if (win.bucket === 'week') return localStartOfWeek(ms, win.tz);
    if (win.bucket === 'hour') return win.chartFrom + Math.floor((ms - win.chartFrom) / HOUR) * HOUR;
    return localStartOfDay(ms, win.tz);
}

function topCounts(map, limit) {
    return [...map.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([label, count]) => ({ label, count }));
}

function summarize(unsorted, win, now) {
    // The database returns these in time order, the events file in the order
    // they were written; sort so "recent" means recent either way.
    const events = unsorted.slice().sort((a, b) => a.at - b.at);
    const totals = {
        logos: 0,            // Convert Logo tab conversions that produced a vector
        logosFailed: 0,      // ...that did not
        aiFallbacks: 0,      // AI redraw asked for but the original was traced instead
        mockupLogos: 0,      // logos redrawn by the Mockup tab on its way to a mockup
        mockups: 0,
        downloads: 0,
        downloadsByWhat: { 'mockup-png': 0, 'mockup-svg': 0, 'logo-svg': 0 },
        aiCostUsd: 0,
        logins: 0,
        devices: 0,
    };
    const devices = new Set();
    const templates = new Map();
    const colours = new Map();
    const starts = bucketStarts(win, now);
    const index = new Map(starts.map((t, i) => [t, i]));
    const series = starts.map((t) => ({ t, logos: 0, mockups: 0, downloads: 0 }));

    for (const e of events) {
        if (e.client) devices.add(e.client);
        const slot = series[index.get(bucketOf(e.at, win))];
        const d = e.detail || {};
        if (e.kind === 'convert') {
            totals.aiCostUsd += e.costUsd || 0;
            if (d.source === 'mockup') { totals.mockupLogos += 1; continue; }
            if (!e.ok) { totals.logosFailed += 1; continue; }
            totals.logos += 1;
            if (d.ai === 'fallback') totals.aiFallbacks += 1;
            if (slot) slot.logos += 1;
        } else if (e.kind === 'mockup') {
            totals.mockups += 1;
            if (slot) slot.mockups += 1;
            if (d.template) templates.set(d.template, (templates.get(d.template) || 0) + 1);
            if (d.colour) colours.set(d.colour, (colours.get(d.colour) || 0) + 1);
        } else if (e.kind === 'download') {
            totals.downloads += 1;
            if (Object.prototype.hasOwnProperty.call(totals.downloadsByWhat, d.what)) totals.downloadsByWhat[d.what] += 1;
            if (slot) slot.downloads += 1;
        } else if (e.kind === 'login') {
            totals.logins += 1;
        }
    }
    totals.devices = devices.size;
    totals.aiCostUsd = Math.round(totals.aiCostUsd * 100) / 100;

    const recent = events.slice(-15).reverse().map((e) => ({
        at: e.at, kind: e.kind, ok: e.ok, costUsd: e.costUsd, detail: e.detail,
    }));

    return {
        range: win.range,
        from: win.from,
        to: win.to,
        bucket: win.bucket,
        totals,
        series,
        topTemplates: topCounts(templates, 6),
        topColours: topCounts(colours, 6),
        recent,
    };
}

module.exports = { parseRange, parseTzOffset, resolveWindow, summarize };
