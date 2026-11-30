// brief.js — CEO "critical happenings" brief for the G2 glasses.
//
// PRE-BUILT so "brief me" never waits: built on a schedule (BRIEF_TIMES, Dubai
// time — every ~3 hours by default) and after a restart, and published at once
// (BRIEF_REVIEW_MIN=0). The glasses fetch and cache it ahead of time and read
// GET /api/mycroft/brief. Set BRIEF_REVIEW_MIN > 0 to hold each build as a
// draft on the ops console first. A build that comes back with nothing (all
// sources failed) never replaces a good brief.
//
// What goes in, and only if a rule fires (everything else goes to "more"):
//   • Ops highlights from Mycroft — its own wording and figures, stored as
//     given and labelled "per Mycroft" with the time asked (no maths on them).
//   • KPIs (yesterday vs same day last week) — ONLY when BRIEF_KPIS is set:
//     off by ≥ threshold, or any safety incident.
//   • New posts on DTC's official Media Zone (from news.js).
//   • Regulator / competitor news found by web search — kept only when it cites
//     an allow-listed source and every number appears in that source.
//   • Decisions added by the CEO's office on the console.
// A source that fails is reported in the brief, never papered over with old data.
//
// Env: BRIEF_TIMES ("06:30,09:00,12:00,15:00,18:00,21:00"), BRIEF_REVIEW_MIN (0), BRIEF_THRESHOLD_PCT
//      (10), BRIEF_KPIS (comma list), MYCROFT_BRIEF_WEARER (default: news wearer),
//      BRIEF_BOOT_DELAY_MS (60000; first build after a restart), BRIEF_WEB (1).
const axios = require('axios');
const crypto = require('crypto');
const mycroft = require('./mycroft');
const g2news = require('./news');
const llm = require('./llm');
const grounding = require('./grounding');
const kb = require('./kb');

const MAX_CRITICAL = 5;

const cfg = () => ({
  times: (process.env.BRIEF_TIMES || '06:30,09:00,12:00,15:00,18:00,21:00').split(',').map((s) => s.trim()).filter(Boolean),
  reviewMin: Math.max(0, parseInt(process.env.BRIEF_REVIEW_MIN || '0', 10)),
  threshold: Math.max(1, parseFloat(process.env.BRIEF_THRESHOLD_PCT || '10')),
  kpis: (process.env.BRIEF_KPIS || '').split(',').map((s) => s.trim()).filter(Boolean),
  web: process.env.BRIEF_WEB !== '0',
});

// Dubai is UTC+4 all year (no DST).
function dubaiNow(ms = Date.now()) {
  const iso = new Date(ms + 4 * 3600 * 1000).toISOString();
  return { date: iso.slice(0, 10), hhmm: iso.slice(11, 16) };
}

const newId = () => crypto.randomBytes(5).toString('hex');

// ── KPIs from Mycroft ────────────────────────────────────────────────────────
function parseNum(s) {
  const m = /(-?\d[\d,]*(?:\.\d+)?)\s*([kmb])?/i.exec(String(s || ''));
  if (!m) return null;
  const n = parseFloat(m[1].replace(/,/g, ''));
  const mult = { k: 1e3, m: 1e6, b: 1e9 }[(m[2] || '').toLowerCase()] || 1;
  return Number.isFinite(n) ? n * mult : null;
}

// "Metric | yesterday | last week" lines → [{ metric, now, prev, nowText, prevText }]
function parseKpiLines(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.split('|').map((s) => s.trim());
    // Drop a list marker ("1. ", "- ", "• ", "**") from the metric name only.
    parts[0] = parts[0].replace(/^(?:\d+[.)]\s+|[-*•]+\s*)/, '').replace(/\*/g, '').trim();
    if (parts.length < 3 || !parts[0] || /^metric$/i.test(parts[0])) continue;
    const now = parseNum(parts[1]);
    const prev = parseNum(parts[2]);
    if (now == null) continue; // "n/a" — Mycroft has no figure; never guess one
    out.push({ metric: parts[0].slice(0, 40), now, prev, nowText: parts[1].slice(0, 20), prevText: parts[2].slice(0, 20) });
  }
  return out;
}

function kpiItems(rows, threshold) {
  const critical = [];
  const more = [];
  for (const r of rows) {
    const safety = /incident|accident|outage|injur|fatal/i.test(r.metric);
    const pct = r.prev ? ((r.now - r.prev) / Math.abs(r.prev)) * 100 : null;
    const pctTxt = pct == null ? '' : `${pct >= 0 ? '+' : ''}${Math.round(pct)}%`;
    const item = {
      id: newId(),
      kind: 'kpi',
      title:
        safety && r.now > 0
          ? `${r.metric}: ${r.nowText} yesterday`
          : `${pct != null && pct < 0 ? '▼' : '▲'} ${r.metric} ${pctTxt} vs last wk (${r.nowText})`,
      detail: `Yesterday ${r.nowText}; same day last week ${r.prevText}.`,
      source: 'DTC ops (Mycroft)',
    };
    if ((safety && r.now > 0) || (pct != null && Math.abs(pct) >= threshold)) critical.push(item);
    else more.push({ ...item, title: `${r.metric} ${r.nowText}${pctTxt ? ` (${pctTxt} vs last wk)` : ''}` });
  }
  return { critical, more };
}

async function fetchKpis(wearer, kpis) {
  const prompt =
    `For DTC, give yesterday's value and the value for the same weekday last week for each metric: ${kpis.join(', ')}. ` +
    'Reply ONLY with one line per metric in exactly this form: Metric | yesterday | last week. ' +
    'Use plain numbers (k/m allowed). Write n/a when you do not have the figure. No other text.';
  const r = await mycroft.askFinal(wearer, prompt, { maxPolls: 4 });
  if (r.status !== 'success') return { rows: [], error: `ops data unavailable (${r.status})` };
  const rows = parseKpiLines(r.text);
  return rows.length ? { rows, error: '' } : { rows: [], error: 'ops data unavailable (no figures)' };
}

// ── Ops highlights from Mycroft (stored as given) ─────────────────────────────
// Mycroft's own lines, kept word for word: the relay does no maths on them, so a
// figure is exactly what Mycroft reported. Labelled with the time they were asked.
function parseHighlights(text) {
  const t = String(text || '').trim();
  if (!t || /\bNO_DATA\b/i.test(t) || mycroft.looksLikeFiller(t)) return [];
  return t
    .split(/\r?\n/)
    .map((l) => l.replace(/^(?:\d+[.)]\s+|[-*•]+\s*)/, '').replace(/\*\*/g, '').trim())
    .filter((l) => l.length >= 8 && !/^(here|sure|below|these)\b/i.test(l))
    .slice(0, 3);
}

// ── Trips and revenue: DTC taxi drivers + Bolt, combined ────────────────────
// Asked separately so the brief never leads with one channel's slice as if it
// were DTC's whole day (seen 2026-11-28: "Total trips: 57" = drivers only).
// Mycroft gives each channel; the relay adds them up, so the total is exactly
// the sum of figures Mycroft reported. A channel missing → no volume items.
function parseVolumes(text) {
  const t = String(text || '');
  if (/\bNO_DATA\b/i.test(t)) return null;
  const line = (tag) => {
    const m = new RegExp(
      `^[\\s\\-*•]*\\**${tag}\\**\\s*[:\\-]?\\s*trips\\s*[=:]\\s*([\\d,]+)\\s*[,;·|]?\\s*revenue\\s*[=:]\\s*(?:AED|dh?irhams?)?\\s*([\\d,]+(?:\\.\\d+)?)`,
      'im',
    ).exec(t);
    if (!m) return null;
    const trips = parseNum(m[1]);
    const revenue = parseNum(m[2]);
    return trips === null || revenue === null ? null : { trips, revenue };
  };
  const taxi = line('TAXI');
  const bolt = line('BOLT');
  return taxi && bolt ? { taxi, bolt } : null;
}

const fmtInt = (n) => Math.round(n).toLocaleString('en-US');
const fmtAed = (n) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// A finished day's figures only grow as data arrives, so a later build that
// reports a channel well below an earlier build for the same day is a partial
// read (seen 2026-11-30: drivers 50 trips / AED 18,619 at 08:37, then 13 / 962
// at 09:00). The earlier, larger reading is kept and the brief says so.
// In memory only: a redeploy starts the day afresh.
const DROP_TOLERANCE = 0.9; // a channel may come in up to 10% lower before it counts as a drop
const dayVolumes = new Map(); // date -> { taxi: {trips, revenue, hhmm}, bolt: {...} }
function guardVolumes(v, date, hhmm) {
  const prev = dayVolumes.get(date) || {};
  const out = {};
  const kept = [];
  for (const ch of ['taxi', 'bolt']) {
    const now = { ...v[ch], hhmm };
    const p = prev[ch];
    const dropped = p && (now.trips < p.trips * DROP_TOLERANCE || now.revenue < p.revenue * DROP_TOLERANCE);
    out[ch] = dropped ? p : now;
    if (dropped) kept.push({ ch, prev: p, now });
  }
  for (const k of [...dayVolumes.keys()]) if (k !== date) dayVolumes.delete(k);
  dayVolumes.set(date, out);
  return { v: out, kept };
}

const CH_NAME = { taxi: 'drivers', bolt: 'Bolt' };
function volumeItems(v, hhmm, kept = []) {
  const trips = v.taxi.trips + v.bolt.trips;
  const revenue = Math.round((v.taxi.revenue + v.bolt.revenue) * 100) / 100;
  const note = kept
    .map((k) => ` ${CH_NAME[k.ch]}: kept the ${k.prev.hhmm} figure; Mycroft's ${k.now.hhmm} figure (${fmtInt(k.now.trips)} trips, AED ${fmtAed(k.now.revenue)}) was lower, so looked partial.`)
    .join('');
  const detail = `Bolt + DTC taxi drivers, added up from Mycroft's figures at ${hhmm} (Dubai).${note}`;
  return [
    {
      id: newId(),
      kind: 'ops',
      title: `Trips yesterday: ${fmtInt(trips)} (Bolt ${fmtInt(v.bolt.trips)} · drivers ${fmtInt(v.taxi.trips)})`,
      detail,
      source: 'Mycroft',
    },
    {
      id: newId(),
      kind: 'ops',
      title: `Revenue yesterday: AED ${fmtAed(revenue)} (Bolt ${fmtAed(v.bolt.revenue)} · drivers ${fmtAed(v.taxi.revenue)})`,
      detail,
      source: 'Mycroft',
    },
  ];
}

async function fetchVolumes(wearer, hhmm, date) {
  const prompt =
    "For yesterday, give DTC's trips and revenue for two channels, figures exactly as in your data, " +
    'in exactly this format and nothing else:\n' +
    'TAXI trips=<number> revenue=<number>\nBOLT trips=<number> revenue=<number>\n' +
    'TAXI = DTC taxi drivers, BOLT = Bolt. Revenue in AED. If you have no data for either, reply NO_DATA.';
  const r = await mycroft.askFinal(wearer, prompt, { maxPolls: 6 });
  if (r.status !== 'success') return { items: [], error: `trips and revenue unavailable (${r.status})` };
  const v = parseVolumes(r.text);
  if (!v) return { items: [], error: 'trips and revenue unavailable (Bolt or taxi figures missing)' };
  const g = guardVolumes(v, date, hhmm);
  return { items: volumeItems(g.v, hhmm, g.kept), error: '' };
}

// A highlight that states a trips or revenue total is dropped: the combined
// figures above are the only totals the brief shows.
const TOTALS_RE = /\b(trips?|revenue|rides?)\b[^.]*?\d|\d[^.]*?\b(trips?|revenue|rides?)\b/i;

// A bare "label: number" line has no context for a CEO: no comparison, no
// reason, often one vehicle or driver (seen 2026-11-30: "Insafe Hands distance:
// 35.63 km"). Dropped unless it says what changed or why.
const BARE_METRIC_RE = /^[^:\d]{1,60}:\s*(?:AED\s*)?[\d.,]+\s*(?:%|km|kms|m|mins?|minutes?|hrs?|hours?|AED|trips?)?\.?$/i;
const CONTEXT_RE = /\b(vs\.?|versus|up|down|rose|fell|increased?|decreased?|above|below|than|normal|target|average|because|due to|after|compared)\b|[+−-]\d/i;
const isJunkHighlight = (l) => BARE_METRIC_RE.test(l) && !CONTEXT_RE.test(l);

async function fetchHighlights(wearer, hhmm) {
  const prompt =
    "For DTC's CEO: give the 3 most important points from yesterday's DTC operations data you can see, " +
    'OTHER than trip or revenue totals (for example fleet, bookings, complaints, safety, changes vs normal). ' +
    'Each point must say what changed or why it matters (vs normal, target or last week); ' +
    'no figures for a single vehicle or driver. ' +
    'One point per line, under 90 characters, figures exactly as in your data. Reply ONLY those lines. ' +
    'If you have no data, reply NO_DATA.';
  const r = await mycroft.askFinal(wearer, prompt, { maxPolls: 6 });
  if (r.status !== 'success') return { items: [], error: `ops highlights unavailable (${r.status})` };
  const lines = parseHighlights(r.text).filter((l) => !TOTALS_RE.test(l) && !isJunkHighlight(l));
  if (!lines.length) return { items: [], error: 'ops highlights unavailable (no data)' };
  return {
    items: lines.map((l) => ({
      id: newId(),
      kind: 'ops',
      title: l.slice(0, 90),
      detail: `As reported by Mycroft at ${hhmm} (Dubai).`,
      source: 'Mycroft',
    })),
    error: '',
  };
}

// ── DTC official news (posted in the last 24 hours) ─────────────────────────
// Kept for a day so every pre-built brief that day still carries it.
const seenNews = new Map(); // url -> first seen (ms)
const NEWS_KEEP_MS = 24 * 3600 * 1000;
function dtcNewsItems(now = Date.now()) {
  const items = (g2news.get().items || []).filter((i) => i && i.detail === 'DTC official' && i.url);
  for (const i of items) if (!seenNews.has(i.url)) seenNews.set(i.url, now);
  const fresh = items.filter((i) => now - seenNews.get(i.url) <= NEWS_KEEP_MS);
  return fresh.map((i) => ({
    id: newId(),
    kind: 'news',
    title: `DTC news: ${i.title}`.slice(0, 90),
    detail: i.title.length > 80 ? i.title : 'New on the DTC Media Zone.',
    source: 'dubaitaxi.ae',
    url: i.url,
  }));
}

// ── Regulator / competitor news (web, cited, allow-listed) ────────────────────
async function pageText(url) {
  try {
    const r = await axios.get(url, { timeout: 10000, maxContentLength: 2e6, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; CommonsBrief/1.0)' } });
    return String(r.data || '')
      .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .slice(0, 8000);
  } catch {
    return '';
  }
}

const sameUrl = (a, b) => String(a).replace(/[?#].*$/, '').replace(/\/$/, '') === String(b).replace(/[?#].*$/, '').replace(/\/$/, '');

async function externalItems(today) {
  const r = await llm.chat({
    web: true,
    maxResults: 8,
    maxTokens: 900,
    system: 'You find recent, verifiable news for a taxi company CEO in Dubai. Use only what your sources state.',
    user:
      `Today is ${today}. Find news from the last 48 hours about: (a) RTA or Dubai government announcements on taxis, ` +
      'ride-hailing, tariffs, Salik or road rules; (b) launches, price changes or partnerships in Dubai by Careem, Uber, ' +
      'Bolt or Hala. Reply ONLY a JSON array (max 4) of {"title": "≤70 chars", "why": "≤100 chars, why it matters to DTC", ' +
      '"url": "the source page", "date": "YYYY-MM-DD"}. Use [] if nothing qualifies. Do not include anything without a source.',
  });
  const list = llm.parseJson(r.text);
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const it of list.slice(0, 4)) {
    if (!it || !it.url || !it.title) continue;
    const cite = r.citations.find((c) => sameUrl(c.url, it.url));
    if (!cite || !grounding.isAllowed(it.url)) continue; // uncited or not on the allow-list
    if (it.date && Date.parse(it.date) < Date.parse(today) - 3 * 864e5) continue; // stale
    const src = [cite.title, cite.content || (await pageText(it.url))].join(' ');
    const claim = `${it.title}. ${it.why || ''}`;
    if (grounding.unsupportedNumbers(claim, src).length) continue;
    const v = await grounding.verifyClaims(claim, [src.slice(0, 6000)]);
    if (!v.ok) continue;
    out.push({
      id: newId(),
      kind: 'external',
      title: String(it.title).slice(0, 90),
      detail: String(it.why || '').slice(0, 140),
      source: `${grounding.hostOf(it.url)}${it.date ? ' · ' + it.date : ''}`,
      url: it.url,
    });
  }
  return out;
}

// ── Build / review / publish ─────────────────────────────────────────────────
let draft = null;
let published = null;
let building = false;
const manual = []; // decisions added on the console, carried into the next build

async function build(label = 'manual') {
  if (building) return draft;
  building = true;
  const c = cfg();
  const now = Date.now();
  const { date, hhmm } = dubaiNow(now);
  const errors = [];
  try {
    const wearer = mycroft.wearerById(process.env.MYCROFT_BRIEF_WEARER) || mycroft.newsWearer();
    // Mycroft: computed KPIs only when the CEO's office has named them
    // (BRIEF_KPIS); otherwise Mycroft's own highlights, stored as given.
    const noWearer = 'ops data unavailable (no Mycroft wearer)';
    const opsTask = !wearer
      ? Promise.resolve({ rows: [], items: [], error: noWearer })
      : c.kpis.length
        ? fetchKpis(wearer, c.kpis).then((k) => ({ ...k, items: [] }))
        : Promise.all([fetchVolumes(wearer, hhmm, date), fetchHighlights(wearer, hhmm)]).then(([v, h]) => ({
            rows: [],
            items: [...v.items, ...h.items],
            error: [v.error, h.items.length ? '' : h.error].filter(Boolean).join('; '),
          }));
    const [ops, ext] = await Promise.all([
      opsTask.catch(() => ({ rows: [], items: [], error: 'ops data unavailable (error)' })),
      c.web && llm.available() ? externalItems(date).catch(() => null) : Promise.resolve([]),
    ]);
    if (ops.error) errors.push(`${ops.error} ${hhmm}`);
    if (ext === null) errors.push(`market and regulator news unavailable ${hhmm}`);
    const k = kpiItems(ops.rows, c.threshold);
    // At most 2 DTC posts count as critical (after a restart every post is
    // "new"); the rest go to "more".
    const news = dtcNewsItems(now);
    // The day a new quarter's results come out (and the day after), they lead the brief.
    const r = kb.newResultsItem(date);
    const results = r ? [{ id: newId(), kind: 'results', title: r.title, detail: 'From DTC\'s published results.', source: r.source, url: r.url }] : [];
    const critical = [...manual.splice(0), ...results, ...ops.items, ...k.critical, ...(ext || []), ...news.slice(0, 2)];
    k.more.unshift(...news.slice(2));
    draft = {
      id: newId(),
      label,
      date,
      builtAt: now,
      builtHhmm: hhmm,
      publishAt: now + c.reviewMin * 60000,
      reviewed: false,
      items: critical.slice(0, MAX_CRITICAL),
      more: [...critical.slice(MAX_CRITICAL), ...k.more].slice(0, 10),
      errors,
    };
    mycroft.logEvent({ kind: 'brief', status: 'built', items: draft.items.length, more: draft.more.length, errors: errors.length });
    if (c.reviewMin === 0) publish();
    return draft;
  } finally {
    building = false;
  }
}

function publish() {
  if (!draft) return published;
  // An empty build (every source failed) never replaces a brief that had content.
  const empty = !draft.items.length && !draft.more.length;
  if (empty && published && (published.items.length || published.more.length)) {
    mycroft.logEvent({ kind: 'brief', status: 'kept_previous', errors: draft.errors.length });
    draft = null;
    return published;
  }
  const status = draft.reviewed ? 'reviewed' : cfg().reviewMin === 0 ? 'auto' : 'unreviewed';
  published = { ...draft, status, publishedAt: Date.now() };
  draft = null;
  mycroft.logEvent({ kind: 'brief', status: 'published', reviewed: published.status === 'reviewed' });
  return published;
}

// Console actions on the draft. → { ok, draft, published, error? }
function review(action, body = {}) {
  const res = () => ({ ok: true, draft, published });
  if (action === 'decision') {
    const title = String(body.title || '').trim().slice(0, 90);
    if (!title) return { ok: false, error: 'title required' };
    const item = { id: newId(), kind: 'decision', title: `Decide today: ${title}`, detail: String(body.detail || '').slice(0, 140), source: "CEO's office" };
    if (draft) draft.items.unshift(item);
    else manual.push(item);
    return res();
  }
  if (!draft) return { ok: false, error: 'no draft brief' };
  const all = [...draft.items, ...draft.more];
  const item = all.find((i) => i.id === body.id);
  if (action === 'drop') {
    if (!item) return { ok: false, error: 'no such item' };
    draft.items = draft.items.filter((i) => i.id !== body.id);
    draft.more = draft.more.filter((i) => i.id !== body.id);
    return res();
  }
  if (action === 'edit') {
    if (!item) return { ok: false, error: 'no such item' };
    if (body.title) item.title = String(body.title).slice(0, 90);
    if (body.detail != null) item.detail = String(body.detail).slice(0, 140);
    return res();
  }
  if (action === 'promote') {
    if (!item) return { ok: false, error: 'no such item' };
    draft.more = draft.more.filter((i) => i.id !== body.id);
    if (!draft.items.includes(item)) draft.items.push(item);
    return res();
  }
  if (action === 'approve') {
    draft.reviewed = true;
    publish();
    return res();
  }
  return { ok: false, error: 'unknown action' };
}

// What the glasses get: the published brief only, trimmed for the HUD.
function forGlasses() {
  if (!published) return { status: 'none', items: [], more: [], errors: [] };
  const strip = ({ id, title, detail, source }) => ({ id, title, detail, source });
  return {
    status: published.status,
    date: published.date,
    builtAt: published.builtAt,
    builtHhmm: published.builtHhmm,
    items: published.items.map(strip),
    more: published.more.map(strip),
    errors: published.errors,
  };
}

const slotsDone = new Set();
function tick() {
  const { date, hhmm } = dubaiNow();
  for (const t of cfg().times) {
    const slot = `${date} ${t}`;
    if (hhmm >= t && !slotsDone.has(slot) && hhmm < addMin(t, 30)) {
      slotsDone.add(slot);
      build(`${t} Dubai`).catch((e) => console.error('[brief] build failed:', e.message));
    }
  }
  if (draft && Date.now() >= draft.publishAt) publish();
}
function addMin(hhmm, min) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = h * 60 + m + min;
  return `${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

// After a restart there is no brief in memory: build one (published straight
// away, tagged unreviewed) so "brief me" works, then follow the schedule.
function start() {
  const delay = parseInt(process.env.BRIEF_BOOT_DELAY_MS || '60000', 10);
  setTimeout(async () => {
    if (!published) {
      await build('after restart').catch((e) => console.error('[brief] first build failed:', e.message));
      if (draft && !published) publish();
    }
    setInterval(tick, 60000);
  }, delay);
}

module.exports = {
  start, build, publish, review, forGlasses,
  getDraft: () => draft, getPublished: () => published,
  _t: { parseKpiLines, parseHighlights, parseVolumes, volumeItems, guardVolumes, isJunkHighlight, TOTALS_RE, kpiItems, parseNum, dubaiNow, addMin, reset: () => { draft = null; published = null; manual.length = 0; seenNews.clear(); slotsDone.clear(); dayVolumes.clear(); } },
};
