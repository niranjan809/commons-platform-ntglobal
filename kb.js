// DTC results knowledge base: published quarterly figures, kept in ONE place
// (kb/dtc-results.json) and read by everything that needs company-level
// numbers: Topic Cues (before Mycroft), the CEO brief (on a new quarter) and
// the glasses (GET /api/kb, which replaced the app's built-in Q1 list).
// Mycroft stays the source for live, daily and driver-level data.
'use strict';

const fs = require('fs');
const path = require('path');

const FILE = path.join(__dirname, 'kb', 'dtc-results.json');
let kb = null;

function load(file = FILE) {
  const j = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!Array.isArray(j.periods) || !j.periods.length) throw new Error('kb: no periods');
  for (const p of j.periods) {
    if (!p.id || !p.label || !/^\d{4}-\d{2}-\d{2}$/.test(p.published || '') || !Array.isArray(p.facts)) {
      throw new Error(`kb: bad period ${p.id}`);
    }
    for (const f of p.facts) {
      if (!Array.isArray(f.keywords) || !f.keywords.length || typeof f.text !== 'string') throw new Error(`kb: bad fact in ${p.id}`);
    }
  }
  // Newest published first.
  j.periods.sort((a, b) => b.published.localeCompare(a.published));
  kb = j;
  return kb;
}

function get() {
  return kb || load();
}

// Same spirit as the app's matcher: lower-case, words only.
function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
}

// Which period a question names, if any ("Q1", "first quarter", "H1", "9M"…).
function periodFor(q) {
  const t = norm(q);
  const periods = get().periods;
  const byId = (id) => periods.find((p) => p.id === id) || null;
  if (/\bq1\b|\bfirst quarter\b/.test(t)) return byId('Q1-2026');
  if (/\bq2\b|\bsecond quarter\b|\bh1\b|\bhalf year\b|\bfirst half\b/.test(t)) return byId('Q2-2026');
  if (/\bq3\b|\bthird quarter\b|\b9m\b|\bnine months\b/.test(t)) return byId('Q3-2026');
  return null;
}

// Live questions ("yesterday", "today", "this week"…) are Mycroft's, never the KB's.
// Same list as the app's isVolatileQuery (src/cache.ts) — keep the two aligned.
const VOLATILE_RE =
  /\b(today|tonight|yesterday|last night|now|right now|currently|recent(ly)?|this (week|month|morning)|(last|past)\s+(few\s+|couple\s+of\s+)?(\d+\s+)?(days?|weeks?|months?|hours?)|per day|per week|daily|weekly|day.?wise|so far|latest)\b/i;

// Facts for a question or topic: from the named period; otherwise the newest
// period that has a matching fact. Every keyword of a fact must appear. First
// match per period wins, so the file lists specific keyword sets first.
function match(q, { all = false } = {}) {
  if (VOLATILE_RE.test(String(q || ''))) return [];
  const t = ` ${norm(q)} `;
  if (!t.trim()) return [];
  const named = periodFor(q);
  const periods = named ? [named] : get().periods;
  for (const p of periods) {
    const out = [];
    for (const f of p.facts) {
      if (f.keywords.every((k) => t.includes(` ${k} `) || t.includes(` ${k}s `))) {
        out.push({ period: p.label, text: f.text, source: p.sources[0] });
        if (!all) break;
      }
    }
    if (out.length) return out;
  }
  return [];
}

// Company-level topics the KB can speak to (Topic Cues checks this before Mycroft).
const COMPANY_RE = /\b(revenue|ebitda|profit|earnings|results|fleet|market share|dividend|net debt|cash|quarter|q[123]|h1|9m|national taxi|plates|bolt trips|airport trips|ev|electric)\b/i;
// A named month ("Bolt trips in October") or a live window is operational data
// for Mycroft, not a published quarter.
const MONTH_RE = /\b(jan(uary)?|feb(ruary)?|march|april|may|june|july|aug(ust)?|sept?(ember)?|oct(ober)?|nov(ember)?|dec(ember)?)\b/i;
function isCompanyTopic(s) {
  const t = String(s || '');
  return COMPANY_RE.test(t) && !MONTH_RE.test(t) && !VOLATILE_RE.test(t);
}

// For the glasses: checked facts only, no internals.
function forGlasses() {
  const j = get();
  return {
    checked: j.checked,
    periods: j.periods.map((p) => ({
      id: p.id,
      label: p.label,
      published: p.published,
      headline: p.headline,
      facts: p.facts.map((f) => ({ keywords: f.keywords, text: f.text })),
    })),
  };
}

// A brief item for the day after a quarter's results are published (Dubai date).
function newResultsItem(dubaiDate) {
  const p = get().periods[0];
  if (!p || !dubaiDate) return null;
  const days = (Date.parse(dubaiDate) - Date.parse(p.published)) / 86400000;
  if (days < 0 || days > 1) return null;
  return { title: `DTC ${p.label} results: ${p.headline.replace(/^Q\d \d{4}: /, '')}`.slice(0, 120), source: 'DTC results', url: p.sources[0] };
}

module.exports = { load, get, match, periodFor, isCompanyTopic, forGlasses, newResultsItem };
